const PRIME = 0x100000001b3n;
const SEED = 0xcbf29ce484222325n;

export class Dbl {
  constructor(readonly value: number) {}
}

function wrap(value: bigint): bigint {
  return BigInt.asIntN(64, value);
}

function rawBits(value: number): bigint {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, false);
  return view.getBigInt64(0, false);
}

export function text(value: string | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  let hash = wrap(SEED);
  for (let index = 0; index < value.length; index++) {
    hash = wrap((hash ^ BigInt(value.charCodeAt(index))) * PRIME);
  }
  return wrap(hash);
}

function valueOf(part: unknown): bigint {
  if (part === null || part === undefined) return 0n;
  if (part instanceof Dbl) return rawBits(part.value);
  if (Array.isArray(part)) return fold([...part].sort().map((value) => valueOf(value)));
  if (typeof part === 'bigint') return wrap(part);
  if (typeof part === 'boolean') return part ? 1n : 0n;
  if (typeof part === 'number') {
    return Number.isInteger(part) ? wrap(BigInt(part)) : rawBits(part);
  }
  return text(String(part));
}

export function of(...parts: unknown[]): bigint {
  let hash = wrap(SEED);
  for (const part of parts) {
    hash = wrap((hash ^ valueOf(part)) * PRIME);
  }
  return wrap(hash);
}

export function fold(values: Iterable<bigint>): bigint {
  let hash = wrap(SEED);
  for (const value of values) {
    hash = wrap((hash ^ wrap(value)) * PRIME);
  }
  return wrap(hash);
}

export function compare(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function debug(hash: bigint): string {
  return BigInt.asUintN(64, hash).toString(16).padStart(16, '0');
}
