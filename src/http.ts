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
import type { SyncManifest } from './models.js';
import { parseSyncRequest } from './schema.js';
import { applyItems, fullRequest, manifestOf, requestFor } from './state.js';
import { manifestJson } from './models.js';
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
    this.hub = new Hub(options.log);
    this.app.use(
      express.json({
        limit: '8mb',
        verify: (request, _response, buffer) => {
          (request as Request).rawBody = buffer.toString('utf8');
        },
      }),
    );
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
      void request;
      send(response, 200, manifestJson(manifestOf(this.state)));
    });

    this.app.get('/api/v1/state', this.guard('state'), (_request, response) => {
      send(response, 200, fullRequest(this.state));
    });

    this.app.get('/api/v1/devices', this.guard('devices'), (_request, response) => {
      send(response, 200, {
        devices: this.store.listDevices(),
        connected: this.hub.connectedFingerprints(),
      });
    });

    this.app.post('/api/v1/sync', this.guard('sync', true), (request, response) => {
      this.handleSync(request, response);
    });

    this.app.post('/api/v1/progress', this.guard('progress', true), (request, response) => {
      this.handleSync(request, response);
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
    const verified = this.verify(request, 'pair', true);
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

  private handleSync(request: Request, response: Response): void {
    const raw = request.rawBody ?? '';
    let body: unknown = request.body;
    if (raw.length > 0)
      try {
        body = parseJson64(raw);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log(
          `invalid json from ${request.auth?.fingerprint ?? 'unknown'} (${raw.length} bytes): ${message} :: ${raw.slice(0, 300)}`,
        );
        send(response, 400, { error: 'invalid json' });
        return;
      }
    const parsed = parseSyncRequest(body);
    if (!parsed.ok) {
      this.options.log(`rejected sync from ${request.auth?.fingerprint ?? 'unknown'}: ${parsed.error}`);
      send(response, 400, { error: 'invalid request', details: parsed.error });
      return;
    }

    const changed = applyItems(this.state, parsed.request.data);
    this.store.markChanged(changed);
    if (changed.length > 0) {
      this.hub.broadcast(
        { type: 'items', data: changed, root: manifestOf(this.state).root },
        request.auth?.fingerprint ?? null,
      );
    }
    this.options.log(
      `sync from ${request.auth?.fingerprint ?? 'unknown'}: ${parsed.request.data.length} item(s) in, ` +
        `${changed.length} changed`,
    );
    send(response, 200, requestFor(this.state, parsed.request));
  }

  private verify(request: Request, op: string, withBody = false): Verified | { error: string; status: number } {
    const publicKey = header(request, 'x-public-key');
    const timestamp = Number(header(request, 'x-timestamp'));
    const signature = header(request, 'x-signature');
    if (!publicKey || !signature || !Number.isFinite(timestamp)) {
      return { error: 'unauthorized', status: 401 };
    }
    if (!isFresh(timestamp, this.options.requestWindowMs)) {
      return { error: 'expired request', status: 401 };
    }
    const body = withBody ? (request.rawBody ?? '') : '';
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

  private guard(op: string, withBody = false) {
    return (request: Request, response: Response, next: NextFunction): void => {
      const verified = this.verify(request, op, withBody);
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
      manifest: manifestJson(manifestOf(this.state))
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
      this.hub.send(client, { type: 'error', error: 'invalid json' });
      return;
    }

    if (message.type === 'ping') {
      this.hub.send(client, { type: 'pong' });
      return;
    }

    if (message.type === 'sync') {
      const parsed = parseSyncRequest(message);
      if (!parsed.ok) {
        this.hub.send(client, { type: 'error', error: parsed.error });
        return;
      }
      const changed = applyItems(this.state, parsed.request.data);
      this.store.markChanged(changed);
      if (changed.length > 0) {
        this.hub.broadcast(
          { type: 'items', data: changed, root: manifestOf(this.state).root },
          client.fingerprint,
        );
      }
      this.hub.send(client, { type: 'ack', data: requestFor(this.state, parsed.request) });
      return;
    }

    if (message.type === 'manifest') {
      const manifest = manifestJson(manifestOf(this.state));
      this.hub.send(client, { type: 'manifest', manifest });
    }
  }
}

function header(request: Request, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function bodyPassword(request: Request): string {
  const body = request.body as { password?: unknown } | undefined;
  return typeof body?.password === 'string' ? body.password : '';
}

function send(response: Response, status: number, body: unknown): void {
  response.status(status).type('application/json; charset=utf-8').send(big.stringify(body));
}
