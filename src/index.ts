import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SyncServer } from './http.js';
import { loadOrCreateIdentity } from './identity.js';
import { RequestLog } from './requests.js';
import { Store } from './store.js';

const log = (message: string): void => {
  console.log(`[${new Date().toISOString()}] ${message}`);
};

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '0.0.0.0';
const stateFile = resolve(process.env.STATE_FILE ?? 'data/state.json');
const stateDir = resolve(process.env.STATE_DIR ?? dirname(stateFile));
const requestWindowMs = Number(process.env.REQUEST_WINDOW_MS ?? 5 * 60 * 1000);
const configuredPassword = process.env.PAIRING_PASSWORD ?? '';
const pairingPassword = configuredPassword || randomBytes(4).toString('hex');
const approvalToken = process.env.APPROVAL_TOKEN ?? '';
const publicKeyFile = resolve(
  process.env.IDENTITY_PUBLIC_FILE ?? join(stateDir, 'identity.pub.pem'),
);
const privateKeyFile = resolve(
  process.env.IDENTITY_PRIVATE_FILE ?? join(stateDir, 'identity.key.pem'),
);
const requestsFile = resolve(process.env.REQUESTS_LOG ?? join(stateDir, 'requests.log'));

const requests = new RequestLog(requestsFile, log);
log(`request log: ${requestsFile}`);

const store = new Store(stateDir, log);
await store.load();
store.markDirty();

const identity = await loadOrCreateIdentity(publicKeyFile, privateKeyFile, log);
log(`identity: ${publicKeyFile} / ${privateKeyFile}`);
log(
  configuredPassword
    ? `pairing password: ${pairingPassword}`
    : `pairing password: ${pairingPassword} (generated, set PAIRING_PASSWORD to pin it)`,
);
if (approvalToken.length > 0) log('pairing mode: manual validation (APPROVAL_TOKEN is set)');

const server = new SyncServer(store, {
  port,
  host,
  requestWindowMs,
  pairingPassword,
  approvalToken,
  identity,
  log,
  requests,
});

await server.listen();
log(`sync server listening on http://${host}:${port} (state: ${stateDir})`);

let stopping = false;
const shutdown = async (signal: string): Promise<void> => {
  if (stopping) return;
  stopping = true;
  log(`received ${signal}, flushing state`);
  await server.close();
  await store.close();
  await requests.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
