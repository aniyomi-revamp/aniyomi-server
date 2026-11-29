import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { applyItems, manifestOf } from '../src/state.js';
import { itemOf, categoryItemOf, entryKey } from '../src/models.js';
import { of } from '../src/hash.js';
import type { ItemPayload } from '../src/models.js';

function field(key: string, value: string | boolean) {
  return { key, value, hash: of(key, value), time: 1n };
}

function payload(entryUrl: string, itemUrl: string, name: string, seen: boolean): ItemPayload {
  const ref = { source: 42n, entryUrl, itemUrl };
  return { ref, fields: [field('seen', seen), field('name', name)] };
}

const dir = await mkdtemp(join(tmpdir(), 'aniyomi-store-'));

const store = new Store(dir, (message) => console.log(`  ${message}`));
await store.load();
const items = [
  itemOf('anime', 'item', 1, payload('/m/one', '1/1/1', 'item 1', true)),
  itemOf('anime', 'item', 1, payload('/m/one', '1/1/2', 'item 2', false)),
  itemOf('anime', 'entry', 1, payload('/m/one', '/m/one', 'entry', true)),
  categoryItemOf('anime', 1, { name: 'Peut-être un jour ', order: 1n, flags: 24n }),
];
const changed = applyItems(store.repos, items);
store.markChanged(changed);
await store.close();

const first = manifestOf(store.repos);

const reloaded = new Store(dir, (message) => console.log(`  ${message}`));
await reloaded.load();
const second = manifestOf(reloaded.repos);

function tree(root: string, indent = ''): Promise<string> {
  return (async () => {
    const lines: string[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      lines.push(`${indent}${entry.name}${entry.isDirectory() ? '/' : ''}`);
      if (entry.isDirectory()) lines.push(await tree(join(root, entry.name), `${indent}  `));
    }
    return lines.filter((line) => line.length > 0).join('\n');
  })();
}

console.log(await tree(dir));
console.log(`root before reload: ${first.root}`);
console.log(`root after reload : ${second.root}`);
const ok = first.root === second.root && first.root !== 0n;
console.log(ok ? 'ROUND TRIP OK' : 'ROUND TRIP MISMATCH');
console.log(`entry key: ${entryKey({ source: 42n, entryUrl: '/m/one' })}`);
await rm(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
