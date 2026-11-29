import { z } from 'zod';
import {
  CategoryDeletePayload,
  CategoryState,
  DeletePayload,
  Item,
  ItemPayload,
  ItemType,
  RawMap,
  SyncRequest,
  categoryDeleteItemOf,
  categoryHash,
  categoryItemOf,
  deleteItemOf,
  entryKey,
  isCategoryDeleteState,
  isCategoryState,
  isDeleteState,
  isItemState,
  itemOf,
  payloadHash,
  readEntryRef,
  readPayload,
  toBigInt,
  toNumber,
} from './models.js';

const envelope = z.object({
  root: z.union([z.bigint(), z.number(), z.string()]).optional(),
  data: z.array(z.unknown()).max(20_000).default([]),
  cursor: z.union([z.bigint(), z.number(), z.string()]).optional(),
  ended: z.boolean().optional(),
});

export type ParseResult =
  | { ok: true; request: SyncRequest }
  | { ok: false; error: string };

type ItemResult = { item: Item } | { error: string };

export function parseSyncRequest(raw: unknown): ParseResult {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((issue) => issue.message).join(', ') };
  }
  const data: Item[] = [];
  for (let index = 0; index < parsed.data.data.length; index++) {
    const result = parseItem(parsed.data.data[index]);
    if ('error' in result) return { ok: false, error: `data[${index}]: ${result.error}` };
    data.push(result.item);
  }
  return {
    ok: true,
    request: {
      root: toBigInt(parsed.data.root),
      data,
      cursor: toNumber(parsed.data.cursor, 0),
      ended: parsed.data.ended !== false,
    },
  };
}

export function parseItem(raw: unknown): ItemResult {
  if (!raw || typeof raw !== 'object') return { error: 'item must be an object' };
  const map = raw as RawMap;
  const repo = typeof map.repo === 'string' ? map.repo : '';
  if (repo.length === 0) return { error: 'missing repo' };
  const kind = typeof map.kind === 'string' ? map.kind : '';
  const time = toNumber(map.time, Date.now());
  const type = map.type === ItemType.DELETE ? ItemType.DELETE : ItemType.UPDATE;
  const payload = map.payload;

  if (kind === 'category') {
    if (type === ItemType.DELETE) {
      if (!isCategoryDeleteState(payload)) return { error: 'invalid category delete payload' };
      const deleteItem = categoryDeleteItemOf(repo, time, (payload as CategoryDeletePayload).name);
      return verifyHash(map, deleteItem) ? { item: deleteItem } : { error: hashError(map, deleteItem) };
    }
    if (!isCategoryState(payload)) return { error: 'invalid category payload' };
    const category = payload as CategoryState;
    const categoryItem = categoryItemOf(repo, time, category);
    return verifyHash(map, categoryItem) ? { item: categoryItem } : { error: hashError(map, categoryItem) };
  }

  if (type === ItemType.DELETE) {
    if (!isDeleteState(payload)) return { error: 'invalid delete payload' };
    const ref = readEntryRef((payload as DeletePayload).ref);
    const deleteItem = deleteItemOf(repo, kind, time, ref);
    return verifyHash(map, deleteItem) ? { item: deleteItem } : { error: hashError(map, deleteItem) };
  }

  if (!isItemState(payload)) return { error: 'invalid item payload' };
  const state = itemOf(repo, kind, time, readPayload(payload));
  return verifyHash(map, state) ? { item: state } : { error: hashError(map, state) };
}

function verifyHash(raw: RawMap, item: Item): boolean {
  if (raw.hash === undefined || raw.hash === null) return true;
  return toBigInt(raw.hash) === item.hash;
}

function hashError(raw: RawMap, item: Item): string {
  return `${item.repo}/${item.kind}: hash mismatch (claimed ${String(raw.hash)}, expected ${item.hash})`;
}

export { categoryHash, entryKey, payloadHash, readPayload };
