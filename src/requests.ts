import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

function preview(text: string, limit = 1200): string {
  if (text.length === 0) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}...(+${flat.length - limit})`;
}

export interface HttpLogEntry {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  device?: string;
  requestBody?: string;
  responseBody?: string;
}

export class RequestLog {
  private queue: string[] = [];
  private writing = false;
  private closed = false;

  constructor(
    private readonly file: string,
    private readonly onError: (message: string) => void = () => {},
  ) {
    void mkdir(dirname(file), { recursive: true }).catch(() => {});
  }

  get path(): string {
    return this.file;
  }

  write(entry: string): void {
    if (this.closed) return;
    this.queue.push(`[${new Date().toISOString()}] ${entry}`);
    void this.drain();
  }

  http(entry: HttpLogEntry): void {
    const device = entry.device && entry.device.length > 0 ? entry.device : '-';
    const parts = [
      `http ${entry.method} ${entry.path} -> ${entry.status}`,
      `${entry.durationMs}ms`,
      `device=${device}`,
    ];
    const clientHash = clientHashOf(entry.path);
    if (clientHash !== null) parts.push(`client=${clientHash}`);
    const request = preview(entry.requestBody ?? '');
    if (request.length > 0) parts.push(`in(${(entry.requestBody ?? '').length}b)=${request}`);
    const response = preview(entry.responseBody ?? '');
    if (response.length > 0) parts.push(`out(${(entry.responseBody ?? '').length}b)=${response}`);
    this.write(parts.join(' '));
  }

  ws(direction: 'in' | 'out', device: string, summary: string, payload = ''): void {
    const body = preview(payload);
    const suffix = body.length > 0 ? ` ${body}` : '';
    this.write(`ws ${direction} device=${device.length > 0 ? device : '-'} ${summary}${suffix}`);
  }

  private async drain(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        const batch = `${this.queue.splice(0, this.queue.length).join('\n')}\n`;
        await appendFile(this.file, batch, 'utf8');
      }
    } catch (error) {
      this.onError(`could not write ${this.file}: ${String(error)}`);
    } finally {
      this.writing = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.drain();
  }
}

function clientHashOf(path: string): string | null {
  const query = path.includes('?') ? path.slice(path.indexOf('?') + 1) : '';
  if (query.length === 0) return null;
  for (const pair of query.split('&')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    if (pair.slice(0, index) !== 'hash') continue;
    try {
      return decodeURIComponent(pair.slice(index + 1));
    } catch {
      return pair.slice(index + 1);
    }
  }
  return null;
}
