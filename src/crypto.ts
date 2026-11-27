import { createHash, createPublicKey, createVerify } from 'node:crypto';

export function fingerprint(publicKeyBase64: string): string {
  const der = Buffer.from(publicKeyBase64, 'base64');
  return createHash('sha256').update(der).digest().subarray(0, 8).toString('hex');
}

export function verifySignature(
  publicKeyBase64: string,
  data: string,
  signatureBase64: string,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(data, 'utf8');
    return verifier.verify(key, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

export function isFresh(timestamp: number, windowMs: number): boolean {
  return Math.abs(Date.now() - timestamp) <= windowMs;
}
