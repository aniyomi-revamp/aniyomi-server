import JSONbig from 'json-bigint';
import type { WebSocket } from 'ws';

const big = JSONbig({ useNativeBigInt: true, storeAsString: false });

export interface Client {
  fingerprint: string;
  name: string;
  socket: WebSocket;
}

export class Hub {
  private readonly clients = new Map<string, Set<Client>>();

  constructor(private readonly log: (message: string) => void = () => {}) {}

  add(client: Client): void {
    const bucket = this.clients.get(client.fingerprint) ?? new Set<Client>();
    bucket.add(client);
    this.clients.set(client.fingerprint, bucket);
    this.log(`device connected: ${client.fingerprint} (${client.name || 'unnamed'})`);
  }

  remove(client: Client): void {
    const bucket = this.clients.get(client.fingerprint);
    if (!bucket) return;
    bucket.delete(client);
    if (bucket.size === 0) {
      this.clients.delete(client.fingerprint);
      this.log(`device disconnected: ${client.fingerprint}`);
    }
  }

  get size(): number {
    let total = 0;
    for (const bucket of this.clients.values()) total += bucket.size;
    return total;
  }

  connectedFingerprints(): string[] {
    return [...this.clients.keys()];
  }

  send(client: Client, message: unknown): void {
    if (client.socket.readyState !== client.socket.OPEN) return;
    const payload = serialize(message);
    client.socket.send(payload);
    this.log(`sent to ${client.fingerprint} (${client.name || 'unnamed'}): ${describe(message)} ${payload}`);
  }

  broadcast(message: unknown, originFingerprint: string | null): number {
    const payload = serialize(message);
    let delivered = 0;
    for (const [fingerprint, bucket] of this.clients) {
      if (fingerprint === originFingerprint) continue;
      for (const client of bucket) {
        if (client.socket.readyState !== client.socket.OPEN) continue;
        client.socket.send(payload);
        this.log(`sent to ${client.fingerprint} (${client.name || 'unnamed'}): ${describe(message)} ${payload}`);
        delivered++;
      }
    }
    return delivered;
  }
}

function describe(message: unknown): string {
  if (!message || typeof message !== 'object') return typeof message;
  const map = message as Record<string, unknown>;
  const type = String(map.type ?? 'unknown');
  if (Array.isArray(map.data)) return `${type} items=${map.data.length}`;
  if (map.manifest) return type;
  return type;
}

function serialize(message: unknown): string {
  return big.stringify(message);
}
