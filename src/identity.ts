import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface Identity {
  publicKey: string;
  privateKey: string;
}

export async function loadOrCreateIdentity(
  publicPath: string,
  privatePath: string,
  log: (message: string) => void,
): Promise<Identity> {
  const existing = await readPair(publicPath, privatePath);
  if (existing) return existing;

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const identity: Identity = {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
  log('generated a new server identity');

  await writePair(publicPath, privatePath, identity);
  return identity;
}

async function readPair(publicPath: string, privatePath: string): Promise<Identity | null> {
  try {
    const [publicPem, privatePem] = await Promise.all([
      readFile(publicPath, 'utf8'),
      readFile(privatePath, 'utf8'),
    ]);
    return {
      publicKey: toBase64(createPublicKey(publicPem)),
      privateKey: toBase64(createPrivateKey(privatePem), 'pkcs8'),
    };
  } catch {
    return null;
  }
}

async function writePair(publicPath: string, privatePath: string, identity: Identity): Promise<void> {
  const publicPem = createPublicKey({
    key: Buffer.from(identity.publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  })
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const privatePem = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();

  await mkdir(dirname(publicPath), { recursive: true });
  await mkdir(dirname(privatePath), { recursive: true });
  await writeFile(publicPath, publicPem, 'utf8');
  await writeFile(privatePath, privatePem, { encoding: 'utf8', mode: 0o600 });
}

function toBase64(
  key: ReturnType<typeof createPublicKey>,
  type: 'spki' | 'pkcs8' = 'spki',
): string {
  return (key.export({ type, format: 'der' }) as Buffer).toString('base64');
}
