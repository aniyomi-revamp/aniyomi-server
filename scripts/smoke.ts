import { generateKeyPairSync, sign } from 'node:crypto';
import JSONbig from 'json-bigint';

const big = JSONbig({ useNativeBigInt: true, storeAsString: false });
const SEED = 0xcbf29ce484222325n;
const PRIME = 0x100000001b3n;
const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);

function text(value: string): bigint {
  let hash = wrap(SEED);
  for (let index = 0; index < value.length; index++) {
    hash = wrap((hash ^ BigInt(value.charCodeAt(index))) * PRIME);
  }
  return wrap(hash);
}

function val(part: unknown): bigint {
  if (typeof part === 'boolean') return part ? 1n : 0n;
  if (typeof part === 'bigint') return wrap(part);
  if (typeof part === 'number') return wrap(BigInt(Math.trunc(part)));
  return text(String(part));
}

function of(...parts: unknown[]): bigint {
  let hash = wrap(SEED);
  for (const part of parts) hash = wrap((hash ^ val(part)) * PRIME);
  return wrap(hash);
}

function fold(values: bigint[]): bigint {
  let hash = wrap(SEED);
  for (const value of values) hash = wrap((hash ^ wrap(value)) * PRIME);
  return wrap(hash);
}

const base = 'http://127.0.0.1:8799';
const pairingPassword = process.env.PAIRING_PASSWORD ?? '';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'der' },
});
const publicKeyB64 = Buffer.from(publicKey).toString('base64');

function headers(op: string, body: string): Record<string, string> {
  const timestamp = Date.now();
  const signed = body.length > 0 ? `${op}\n${timestamp}\n${body}` : `${op}\n${timestamp}`;
  const signature = sign('RSA-SHA256', Buffer.from(signed, 'utf8'), {
    key: Buffer.from(privateKey),
    format: 'der',
    type: 'pkcs8',
  }).toString('base64');
  return {
    'content-type': 'application/json',
    'x-public-key': publicKeyB64,
    'x-timestamp': String(timestamp),
    'x-signature': signature,
    'x-device-name': 'smoke-device',
    'x-device-type': 'tablet',
    'x-device-port': '8443',
    ...(pairingPassword.length > 0 ? { 'x-pairing-password': pairingPassword } : {}),
  };
}

async function call(method: string, path: string, op: string, body: unknown, signPayload?: string): Promise<unknown> {
  const payload = body === undefined ? '' : big.stringify(body);
  const signed = signPayload === undefined ? payload : signPayload;
  const response = await fetch(`${base}${path}`, {
    method,
    headers: headers(op, signed),
    body: payload.length > 0 ? payload : undefined,
  });
  const textBody = await response.text();
  console.log(`${method} ${path} -> ${response.status} ${textBody.slice(0, 300)}`);
  return textBody.length > 0 ? JSON.parse(textBody) : null;
}

const source = -12345678901234n;
const entryUrl = 'https://example.org/anime/42';
const chapterUrl = `${entryUrl}/1`;
const entryKey = of(source, entryUrl);

const fields: { key: string; value: boolean | bigint | string; time: bigint }[] = [
  { key: 'bookmark', value: false, time: 0n },
  { key: 'name', value: 'Chapitre 1', time: 0n },
  { key: 'position', value: 12n, time: 0n },
  { key: 'seen', value: true, time: 7n },
];
const sorted = fields
  .map((field) => ({ ...field, hash: of(field.key, field.value) }))
  .sort((left, right) => (left.key < right.key ? -1 : 1));
const payloadHash = fold(sorted.map((field) => field.hash));

function makeItem(bookmark: boolean): unknown {
  const merged = sorted.map((field) =>
    field.key === 'bookmark' ? { ...field, value: bookmark, hash: of(field.key, bookmark) } : field,
  );
  return {
    type: 'update',
    repo: 'anime',
    kind: 'item',
    time: Date.now(),
    hash: fold(merged.map((field) => field.hash)),
    payload: { ref: [source, entryUrl, of(chapterUrl)], fields: merged },
  };
}

const item = makeItem(false);

await (async () => {
  const info = await fetch(`${base}/api/v1/info`);
  console.log('info', await info.text());
  await call('POST', '/api/v1/pair', 'pair', { password: pairingPassword });
  const before = (await call('GET', '/api/v1/manifest', 'manifest', undefined)) as { root: bigint };
  await call('POST', '/api/v1/push', 'push', { root: 0n, data: [item], cursor: 0, ended: true });
  const after = (await call('GET', '/api/v1/manifest', 'manifest', undefined)) as { root: bigint };
  console.log('root before/after', before.root, after.root);
  const repoManifest = (await call('GET', '/api/v1/manifest?repo=anime', 'manifest', undefined)) as {
    hash: bigint;
    entries: { active: Record<string, { hash: bigint }> };
  };
  console.log('expected entry key', entryKey.toString());
  console.log('entry hash in repo manifest', repoManifest.entries.active[entryKey.toString()]?.hash);
  await call('GET', `/api/v1/manifest?repo=anime&entry=${entryKey}`, 'manifest', undefined);
  const query = `repo=anime&entry=${entryKey}&cursor=0&limit=200`;
  await call('GET', `/api/v1/data?${query}`, 'data', undefined, query);
  await websocketTest();
})();

async function websocketTest(): Promise<void> {
  const { WebSocket } = await import('ws');
  const timestamp = Date.now();
  const signature = sign('RSA-SHA256', Buffer.from(`ws\n${timestamp}`, 'utf8'), {
    key: Buffer.from(privateKey),
    format: 'der',
    type: 'pkcs8',
  }).toString('base64');
  const url = `ws://127.0.0.1:8799/api/v1/ws?key=${encodeURIComponent(publicKeyB64)}&ts=${timestamp}&sig=${encodeURIComponent(signature)}`;
  const socket = new WebSocket(url);
  const messages: string[] = [];
  socket.on('message', (data) => {
    const text = data.toString();
    messages.push(text);
    console.log('ws <-', text.slice(0, 120));
  });
  await new Promise<void>((resolve, reject) => {
    socket.on('open', () => resolve());
    socket.on('error', (error) => reject(error));
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await call('POST', '/api/v1/push', 'push', { root: 0n, data: [makeItem(true)], cursor: 0, ended: true });
  await new Promise((resolve) => setTimeout(resolve, 400));
  socket.close();
  console.log('ws messages received:', messages.length);
}
