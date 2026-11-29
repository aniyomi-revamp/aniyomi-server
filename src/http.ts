import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import JSONbig from 'json-bigint';
import { WebSocketServer, type WebSocket } from 'ws';
import { fingerprint, isFresh, verifySignature } from './crypto.js';
import { Hub, type Client } from './hub.js';
import type { Identity } from './identity.js';
import { parseJson64 } from './json64.js';
import {
  CATEGORY_KIND,
  Item,
  itemJson,
  manifestJson,
  repoManifestJson,
  requestJson,
} from './models.js';
import { parseSyncRequest } from './schema.js';
import {
  MAX_PAGE_ITEMS,
  applyItems,
  categoryData,
  dataFor,
  fullRequest,
  manifestOf,
  requestFor,
} from './state.js';
import type { RequestLog } from './requests.js';
import type { Store } from './store.js';

const big = JSONbig({ useNativeBigInt: true, storeAsString: false });

export interface Auth {
  publicKey: string;
  fingerprint: string;
  deviceName: string;
  deviceType: string;
}

declare global {
  namespace Express {
    interface Request {
      rawBody?: string;
      auth?: Auth;
    }
  }
}

export interface ServerOptions {
  port: number;
  host: string;
  requestWindowMs: number;
  pairingPassword: string;
  approvalToken: string;
  identity: Identity;
  log: (message: string) => void;
  requests: RequestLog;
}

interface Verified {
  publicKey: string;
  fingerprint: string;
  deviceName: string;
  deviceType: string;
}

interface PairRequestState {
  publicKey: string;
  deviceName: string;
  deviceType: string;
  status: 'pending' | 'approved' | 'denied';
  createdAt: number;
}

export class SyncServer {
  private readonly hub: Hub;
  private readonly app = express();
  private readonly httpServer: Server;
  private readonly sockets: WebSocketServer;
  private readonly pairRequests = new Map<string, PairRequestState>();

  constructor(
    private readonly store: Store,
    private readonly options: ServerOptions,
  ) {
    this.hub = new Hub((message) => {
      options.log(message.length > 300 ? `${message.slice(0, 300)}...` : message);
      options.requests.write(message);
    });    this.app.use(
      express.json({
        limit: '8mb',
        verify: (request, _response, buffer) => {
          (request as Request).rawBody = buffer.toString('utf8');
        },
      }),
    );
    this.app.use((request, response, next) => {
      const started = Date.now();
      response.on('finish', () => {
        this.options.requests.http({
          method: request.method,
          path: request.originalUrl,
          status: response.statusCode,
          durationMs: Date.now() - started,
          device: request.auth?.fingerprint ?? '',
          requestBody: request.rawBody ?? '',
          responseBody: responsePayload(response),
        });
      });
      next();
    });
    this.app.use((error: Error, _request: Request, response: Response, next: NextFunction) => {
      if (error instanceof SyntaxError) {
        send(response, 400, { error: 'invalid json' });
        return;
      }
      next(error);
    });
    this.registerRoutes();
    this.httpServer = createServer(this.app as unknown as RequestListener);
    this.sockets = new WebSocketServer({ server: this.httpServer, path: '/api/v1/ws' });
    this.sockets.on('connection', (socket, request) => this.onConnection(socket, request));
  }

  private get state() {
    return this.store.repos;
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.options.port, this.options.host, () => resolve());
    });
  }

  async close(): Promise<void> {
    for (const client of this.sockets.clients) client.close();
    this.sockets.close();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private registerRoutes(): void {
    this.app.get('/api/v1/health', (_request, response) => {
      send(response, 200, {
        status: 'ok',
        repos: [...this.state.keys()],
        devices: this.store.devices.size,
        connected: this.hub.size,
        root: manifestOf(this.state).root,
      });
    });

    this.app.get('/api/v1/info', (_request, response) => {
      send(response, 200, this.identity());
    });

    this.app.post('/api/v1/pair', (request, response) => {
      this.handlePair(request, response);
    });

    this.app.get('/api/v1/pair/status', (request, response) => {
      const session = String(request.query.session ?? '');
      const entry = this.pairRequests.get(session);
      if (!entry || Date.now() - entry.createdAt > this.options.requestWindowMs * 2) {
        this.pairRequests.delete(session);
        send(response, 200, { status: 'expired' });
        return;
      }
      if (entry.status === 'approved') {
        send(response, 200, { status: 'approved', ...this.identity() });
        return;
      }
      send(response, 200, { status: entry.status });
    });

    this.app.post('/api/v1/pair/approve', (request, response) => {
      this.decidePair(request, response, 'approved');
    });

    this.app.post('/api/v1/pair/deny', (request, response) => {
      this.decidePair(request, response, 'denied');
    });

    this.app.get('/api/v1/manifest', this.guard('manifest'), (request, response) => {
      const repo = String(request.query.repo ?? '');
      const entry = String(request.query.entry ?? '');
      const manifest = manifestOf(this.state);
      if (repo.length === 0) {
        send(response, 200, { hash: manifest.root });
        return;
      }
      const repoState = this.state.get(repo);
      const repoManifest = manifest.repos[repo];
      if (!repoManifest) {
        if (entry.length > 0) {
          send(response, 404, { error: 'unknown entry' });
          return;
        }
        send(response, 200, {
          hash: 0n,
          entries: { active: {}, deleted: {} },
          categories: { active: {}, deleted: {} },
        });
        return;
      }
      if (entry.length === 0) {
        send(response, 200, repoManifestJson(repoManifest));
        return;
      }
      const entryManifest = repoState?.entryManifest(entry);
      if (!entryManifest) {
        send(response, 404, { error: 'unknown entry' });
        return;
      }
      send(response, 200, {
        hash: entryManifest.hash,
        items: Object.fromEntries(entryManifest.items),
      });
    });

    this.app.get('/api/v1/data', this.guard('data', 'query'), (request, response) => {
      const repo = String(request.query.repo ?? '');
      if (repo.length === 0) {
        send(response, 400, { error: 'missing repo' });
        return;
      }
      const cursor = Number(request.query.cursor ?? 0) || 0;
      const limit = Number(request.query.limit ?? MAX_PAGE_ITEMS) || MAX_PAGE_ITEMS;
      const page =
        String(request.query.kind ?? '') === CATEGORY_KIND
          ? categoryData(this.state, repo, cursor, limit)
          : dataFor(this.state, repo, String(request.query.entry ?? ''), cursor, limit);
      send(response, 200, requestJson(page));
    });

    this.app.get('/api/v1/state', this.guard('state'), (_request, response) => {
      send(response, 200, requestJson(fullRequest(this.state)));
    });

    this.app.get('/api/v1/devices', this.guard('devices'), (_request, response) => {
      send(response, 200, {
        devices: this.store.listDevices(),
        connected: this.hub.connectedFingerprints(),
      });
    });

    this.app.post('/api/v1/push', this.guard('push', 'body'), (request, response) => {
      this.handlePush(request, response);
    });

    this.app.post('/api/v1/sync', this.guard('sync', 'body'), (request, response) => {
      this.handlePush(request, response);
    });

    this.app.post('/api/v1/progress', this.guard('progress', 'body'), (request, response) => {
      this.handlePush(request, response);
    });

    this.app.use((_request, response) => send(response, 404, { error: 'not found' }));
    this.app.use((error: Error, _request: Request, response: Response, next: NextFunction) => {
      if (response.headersSent) {
        next(error);
        return;
      }
      this.options.log(`request failed: ${error.message}`);
      send(response, 500, { error: 'internal error' });
    });
  }

  private identity() {
    return {
      publicKey: this.options.identity.publicKey,
      deviceName: hostname(),
      deviceType: 'server',
      port: this.options.port,
    };
  }

  private pairingMode(): 'password' | 'approval' {
    if (this.options.approvalToken.length > 0) return 'approval';
    return 'password';
  }

  private register(verified: Verified): void {
    this.store.touchDevice({
      fingerprint: verified.fingerprint,
      publicKey: verified.publicKey,
      name: verified.deviceName,
      type: verified.deviceType,
    });
  }

  private handlePair(request: Request, response: Response): void {
    const verified = this.verify(request, 'pair', 'body');
    if ('error' in verified) {
      send(response, verified.status, { status: verified.error });
      return;
    }

    const mode = this.pairingMode();
    if (mode === 'password') {
      const provided = header(request, 'x-pairing-password') || bodyPassword(request);
      if (provided.length === 0) {
        send(response, 401, { status: 'password_required' });
        return;
      }
      if (provided !== this.options.pairingPassword) {
        send(response, 403, { status: 'invalid_password' });
        return;
      }
      this.register(verified);
      request.auth = verified;
      send(response, 200, { status: 'paired', ...this.identity() });
      return;
    }

    const session = randomUUID();
    this.pairRequests.set(session, {
      publicKey: verified.publicKey,
      deviceName: verified.deviceName,
      deviceType: verified.deviceType,
      status: 'pending',
      createdAt: Date.now(),
    });
    this.options.log(
      `pairing request from ${verified.deviceName || verified.fingerprint}: ` +
        `approve with POST /api/v1/pair/approve {"session":"${session}"} and x-admin-token`,
    );
    send(response, 202, { status: 'wait_validation', session });
  }

  private decidePair(request: Request, response: Response, status: 'approved' | 'denied'): void {
    const token = header(request, 'x-admin-token') || String(request.query.token ?? '');
    if (this.options.approvalToken.length === 0 || token !== this.options.approvalToken) {
      send(response, 403, { error: 'invalid admin token' });
      return;
    }
    const session = String((request.body as { session?: unknown } | undefined)?.session ?? request.query.session ?? '');
    const entry = this.pairRequests.get(session);
    if (!entry) {
      send(response, 404, { error: 'unknown session' });
      return;
    }
    entry.status = status;
    if (status === 'approved') {
      this.register({
        publicKey: entry.publicKey,
        fingerprint: fingerprint(entry.publicKey),
        deviceName: entry.deviceName,
        deviceType: entry.deviceType,
      });
    }
    this.options.log(`${status} pairing of ${entry.deviceName || entry.publicKey.slice(0, 16)}`);
    send(response, 200, { status });
  }

  private handlePush(request: Request, response: Response): void {
    const started = Date.now();
    const raw = request.rawBody ?? '';
    let body: unknown = request.body;
    if (raw.length > 0) {
      try {
        body = parseJson64(raw);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log(
          `invalid json from ${request.auth?.fingerprint ?? 'unknown'} (${raw.length} bytes): ${message}`,
        );
        send(response, 400, { error: 'invalid json' });
        return;
      }
    }
    const parsed = parseSyncRequest(body);
    if (!parsed.ok) {
      this.options.log(`rejected sync from ${request.auth?.fingerprint ?? 'unknown'}: ${parsed.error}`);
      send(response, 400, { error: 'invalid request', details: parsed.error });
      return;
    }

    const changed = applyItems(this.state, parsed.request.data);
    this.store.markChanged(changed);
    this.broadcastChanged(changed, request.auth?.fingerprint ?? null);
    this.options.log(
      `push from ${request.auth?.fingerprint ?? 'unknown'}: ${parsed.request.data.length} item(s) in, ` +
        `${changed.length} changed, ${Date.now() - started}ms`,
    );
    send(response, 200, { status: 'ok', changed: changed.length, root: manifestOf(this.state).root });
  }

  private broadcastChanged(changed: Item[], originFingerprint: string | null): void {
    if (changed.length === 0) return;
    const delivered = this.hub.broadcast(
      {
        type: 'items',
        data: changed.map((item) => itemJson(item)),
        root: manifestOf(this.state).root,
      },
      originFingerprint,
    );
    this.options.log(`broadcast ${changed.length} item(s) to ${delivered} socket(s)`);
  }

  private verify(
    request: Request,
    op: string,
    mode: 'none' | 'body' | 'query' = 'none',
  ): Verified | { error: string; status: number } {
    const publicKey = header(request, 'x-public-key');
    const timestamp = Number(header(request, 'x-timestamp'));
    const signature = header(request, 'x-signature');
    if (!publicKey || !signature || !Number.isFinite(timestamp)) {
      return { error: 'unauthorized', status: 401 };
    }
    if (!isFresh(timestamp, this.options.requestWindowMs)) {
      return { error: 'expired request', status: 401 };
    }
    const body =
      mode === 'body' ? (request.rawBody ?? '') : mode === 'query' ? queryOf(request) : '';
    const signed = body.length > 0 ? `${op}\n${timestamp}\n${body}` : `${op}\n${timestamp}`;
    if (!verifySignature(publicKey, signed, signature)) {
      return { error: 'invalid signature', status: 403 };
    }
    return {
      publicKey,
      fingerprint: fingerprint(publicKey),
      deviceName: header(request, 'x-device-name'),
      deviceType: header(request, 'x-device-type'),
    };
  }

  private guard(op: string, mode: 'none' | 'body' | 'query' = 'none') {
    return (request: Request, response: Response, next: NextFunction): void => {
      const verified = this.verify(request, op, mode);
      if ('error' in verified) {
        send(response, verified.status, { error: verified.error });
        return;
      }

      const known = this.store.devices.get(verified.fingerprint);
      const token = this.options.pairingPassword;
      if (!known && token.length > 0) {
        const provided = header(request, 'x-pairing-password') || bodyPassword(request);
        if (provided.length === 0) {
          send(response, 401, { error: 'password_required' });
          return;
        }
        if (provided !== token) {
          send(response, 403, { error: 'invalid_password' });
          return;
        }
      }
      if (!known && this.options.approvalToken.length > 0) {
        send(response, 403, { error: 'device_not_approved' });
        return;
      }

      this.register(verified);
      request.auth = verified;
      next();
    };
  }

  private onConnection(socket: WebSocket, request: IncomingMessage): void {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const publicKey = url.searchParams.get('key') ?? '';
    const signature = url.searchParams.get('sig') ?? '';
    const timestamp = Number(url.searchParams.get('ts') ?? '0');
    const valid =
      publicKey.length > 0 &&
      signature.length > 0 &&
      isFresh(timestamp, this.options.requestWindowMs) &&
      verifySignature(publicKey, `ws\n${timestamp}`, signature);
    const deviceFingerprint = valid ? fingerprint(publicKey) : '';
    const known = valid && this.store.devices.has(deviceFingerprint);
    if (!valid || (!known && this.options.pairingPassword.length > 0)) {
      this.options.requests.write(`ws connect rejected ${request.socket.remoteAddress ?? ''}`);
      socket.close(4403, 'forbidden');
      return;
    }

    const device = this.store.devices.get(deviceFingerprint);
    const client: Client = { fingerprint: deviceFingerprint, name: device?.name ?? '', socket };
    this.hub.add(client);
    this.store.touchDevice({
      fingerprint: deviceFingerprint,
      publicKey,
      name: device?.name ?? '',
      type: device?.type ?? '',
    });

    this.hub.send(client, {
      type: 'manifest',
      manifest: { hash: manifestOf(this.state).root },
    });

    socket.on('message', (data) => this.onMessage(client, data.toString()));
    socket.on('close', () => this.hub.remove(client));
    socket.on('error', () => this.hub.remove(client));
  }

  private onMessage(client: Client, text: string): void {
    let message: Record<string, unknown>;
    try {
      message = parseJson64(text) as Record<string, unknown>;
    } catch {
      this.options.requests.ws('in', client.fingerprint, 'invalid json');
      this.hub.send(client, { type: 'error', error: 'invalid json' });
      return;
    }

    if (message.type === 'ping') {
      this.options.requests.ws('in', client.fingerprint, 'ping', text);
      this.hub.send(client, { type: 'pong' });
      return;
    }

    if (message.type === 'sync') {
      const parsed = parseSyncRequest(message);
      if (!parsed.ok) {
        this.options.requests.ws('in', client.fingerprint, `sync rejected: ${parsed.error}`, text);
        this.hub.send(client, { type: 'error', error: parsed.error });
        return;
      }
      const changed = applyItems(this.state, parsed.request.data);
      this.store.markChanged(changed);
      this.options.requests.ws(
        'in',
        client.fingerprint,
        `sync items=${parsed.request.data.length} changed=${changed.length}`,
        text,
      );
      this.broadcastChanged(changed, client.fingerprint);
      this.hub.send(client, { type: 'ack', data: requestJson(requestFor(this.state, parsed.request)) });
      return;
    }

    if (message.type === 'manifest') {
      this.options.requests.ws('in', client.fingerprint, 'manifest', text);
      this.hub.send(client, {
        type: 'manifest',
        manifest: { hash: manifestOf(this.state).root },
      });
      return;
    }

    this.options.requests.ws('in', client.fingerprint, `unknown type=${String(message.type)}`, text);
  }
}

function header(request: Request, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function queryOf(request: Request): string {
  const url = request.originalUrl ?? '';
  const index = url.indexOf('?');
  return index < 0 ? '' : url.substring(index + 1);
}

function bodyPassword(request: Request): string {
  const body = request.body as { password?: unknown } | undefined;
  return typeof body?.password === 'string' ? body.password : '';
}

function send(response: Response, status: number, body: unknown): void {
  const payload = big.stringify(body);
  response.locals.payload = payload;
  response.status(status).type('application/json; charset=utf-8').send(payload);
}

function responsePayload(response: Response): string {
  const payload = (response.locals as { payload?: unknown }).payload;
  return typeof payload === 'string' ? payload : '';
}
