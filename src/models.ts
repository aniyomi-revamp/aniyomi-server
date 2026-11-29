import { debug, fold, of, text } from './hash.js';

export type RawMap = Record<string, unknown>;

export type RepoName = string;

export type ItemKind = string;

export interface EntryRef {
  source: bigint;
  entryUrl: string;
}

export interface ItemRef extends EntryRef {
  itemUrl: string;
}

export type FieldValue = boolean | bigint | string | string[];

export interface Field {
  key: string;
  value: FieldValue;
  hash: bigint;
  time: bigint;
}

export interface ItemPayload {
  ref: ItemRef;
  fields: Field[];
}

export interface CategoryState {
  name: string;
  order: bigint;
  flags: bigint;
}

export interface DeletePayload {
  ref: EntryRef;
}

export interface CategoryDeletePayload {
  name: string;
}

export interface EntryState {
  ref: EntryRef;
  items: Map<string, ItemState>;
  hash: bigint;
  time: number;
}

export interface ItemOf<P> {
  type: string;
  repo: RepoName;
  kind: ItemKind;
  time: number;
  hash: bigint;
  payload: P;
}

export type ItemState = ItemOf<ItemPayload>;

export type ItemDelete = ItemOf<DeletePayload>;

export type CategoryDelete = ItemOf<CategoryDeletePayload>;

export type Item =
  | ItemState
  | ItemOf<CategoryState>
  | ItemDelete
  | CategoryDelete;

export interface RepoManifest {
  hash: bigint;
  entries: Map<string, bigint>;
  categories: Map<string, bigint>;
  deletes: Map<string, bigint>;
  categoryDeletes: Map<string, bigint>;
}

export interface SyncManifest {
  root: bigint;
  repos: Record<RepoName, RepoManifest>;
}

export interface SyncRequest {
  root: bigint;
  data: Item[];
  cursor: number;
  ended: boolean;
}

export const ItemType = {
  UPDATE: 'update',
  DELETE: 'delete',
} as const;

export const CATEGORY_KIND = 'category';
export const ENTRY_KIND = 'entry';

const FIELD_KINDS: Record<string, 'flag' | 'count' | 'text' | 'list'> = {
  seen: 'flag',
  bookmark: 'flag',
  fillermark: 'flag',
  favorite: 'flag',
  total: 'count',
  upload: 'count',
  order: 'count',
  categories: 'list',
};

export function fieldKind(key: string): 'flag' | 'count' | 'text' | 'list' {
  return FIELD_KINDS[key] ?? 'text';
}

export function strCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.length > 0) return BigInt(value);
  return 0n;
}

export function toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.length > 0) return Number(value);
  return fallback;
}

function toItemKey(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return 0n;
}

export function entryKey(ref: EntryRef): bigint {
  return of(ref.source, ref.entryUrl);
}

export function itemKeyOf(item: Item): string {
  const payload = item.payload as unknown;
  if (isCategoryState(payload)) return `category:${payload.name}`;
  if (isCategoryDeleteState(payload)) return `category:${payload.name}`;
  if (isDeleteState(payload)) return `delete:${entryKey(payload.ref).toString()}`;
  const state = payload as ItemPayload;
  return `${item.repo}:${entryKey(state.ref).toString()}:${state.ref.itemUrl}`;
}

export function fieldOf(key: string, value: FieldValue, time: bigint = 0n): Field {
  return { key, value, hash: of(key, value), time };
}

function fieldMagnitude(field: Field): bigint {
  if (typeof field.value === 'boolean') return field.value ? 1n : 0n;
  if (typeof field.value === 'bigint') return field.value;
  if (Array.isArray(field.value)) return BigInt(field.value.length);
  return 0n;
}

export function mergeField(remote: Field, local: Field): Field {
  if (remote.time > local.time) return remote;
  if (remote.time < local.time) return local;
  if (typeof remote.value === 'boolean' && typeof local.value === 'boolean') {
    const value = remote.value || local.value;
    return { key: remote.key, value, hash: of(remote.key, value), time: remote.time };
  }
  if (Array.isArray(remote.value) && Array.isArray(local.value)) {
    const value = [...new Set([...remote.value, ...local.value])].sort();
    return { key: remote.key, value, hash: of(remote.key, value), time: remote.time };
  }
  if (typeof remote.value === 'string' && typeof local.value === 'string') {
    if (remote.value.length === 0) return local;
    if (local.value.length === 0) return remote;
    return local;
  }
  const remoteMagnitude = fieldMagnitude(remote);
  const localMagnitude = fieldMagnitude(local);
  if (remoteMagnitude !== localMagnitude) return remoteMagnitude > localMagnitude ? remote : local;
  return remote.hash <= local.hash ? remote : local;
}

function isResurrection(remote: ItemState, tombstone: ItemDelete): boolean {
  if (remote.kind !== ENTRY_KIND) return false;
  if (remote.time <= tombstone.time) return false;
  return remote.payload.fields.some((field) => field.key === 'favorite' && field.value === true);
}

export function payloadHash(payload: ItemPayload): bigint {
  const fields = [...payload.fields].sort((left, right) => strCompare(left.key, right.key));
  return fold(fields.map((field) => field.hash));
}

export function mergePayload(remote: ItemPayload, local: ItemPayload): ItemPayload {
  const localFields = new Map(local.fields.map((field) => [field.key, field]));
  const remoteKeys = new Set(remote.fields.map((field) => field.key));
  const merged = remote.fields.map((field) => {
    const current = localFields.get(field.key);
    return current === undefined ? field : mergeField(field, current);
  });
  const kept = local.fields.filter((field) => !remoteKeys.has(field.key));
  const fields = [...merged, ...kept].sort((left, right) => strCompare(left.key, right.key));
  return { ref: remote.ref, fields };
}

export function itemSyncKey(payload: ItemPayload): string {
  return of(payload.ref.source, payload.ref.entryUrl, payload.ref.itemUrl).toString();
}

export function itemFileName(payload: ItemPayload): string {
  return debug(of(payload.ref.source, payload.ref.entryUrl, payload.ref.itemUrl));
}

export function entryHash(items: Iterable<ItemState>): bigint {
  const ordered = [...items].sort((left, right) =>
    strCompare(itemSyncKey(left.payload), itemSyncKey(right.payload)),
  );
  return fold(ordered.map((item) => item.hash));
}

export function itemHash(payload: ItemPayload): bigint {
  return payloadHash(payload);
}

export function categoryHash(category: CategoryState): bigint {
  return text(category.name);
}

export function isItemState(payload: unknown): payload is ItemPayload {
  if (!payload || typeof payload !== 'object') return false;
  const map = payload as RawMap;
  return Array.isArray(map.fields) && map.ref !== undefined && map.ref !== null;
}

export function isCategoryState(payload: unknown): payload is CategoryState {
  if (!payload || typeof payload !== 'object') return false;
  const map = payload as RawMap;
  return typeof map.name === 'string' && map.fields === undefined;
}

export function isDeleteState(payload: unknown): payload is DeletePayload {
  if (!payload || typeof payload !== 'object') return false;
  const map = payload as RawMap;
  return map.ref !== undefined && map.ref !== null && map.fields === undefined;
}

export function isCategoryDeleteState(payload: unknown): payload is CategoryDeletePayload {
  if (!payload || typeof payload !== 'object') return false;
  const map = payload as RawMap;
  return typeof map.name === 'string' && map.flags === undefined && map.order === undefined;
}

export function isCategoryItem(item: Item): item is ItemOf<CategoryState> {
  return item.type === ItemType.UPDATE && isCategoryState(item.payload);
}

export function isCategoryDeleteItem(item: Item): item is CategoryDelete {
  return item.type === ItemType.DELETE && isCategoryDeleteState(item.payload);
}

export function isDeleteItem(item: Item): item is ItemDelete {
  return item.type === ItemType.DELETE && isDeleteState(item.payload);
}

export function itemOf(repo: RepoName, kind: ItemKind, time: number, payload: ItemPayload): ItemState {
  return { type: ItemType.UPDATE, repo, kind, time, hash: payloadHash(payload), payload };
}

export function categoryItemOf(repo: RepoName, time: number, category: CategoryState): ItemOf<CategoryState> {
  return {
    type: ItemType.UPDATE,
    repo,
    kind: CATEGORY_KIND,
    time,
    hash: categoryHash(category),
    payload: category,
  };
}

export function deleteItemOf(repo: RepoName, kind: ItemKind, time: number, ref: EntryRef): ItemDelete {
  return { type: ItemType.DELETE, repo, kind, time, hash: entryKey(ref), payload: { ref } };
}

export function categoryDeleteItemOf(repo: RepoName, time: number, name: string): CategoryDelete {
  return {
    type: ItemType.DELETE,
    repo,
    kind: CATEGORY_KIND,
    time,
    hash: text(name),
    payload: { name },
  };
}

function readFieldValue(key: string, raw: unknown): FieldValue {
  switch (fieldKind(key)) {
    case 'flag':
      return raw === true || raw === 'true';
    case 'count':
      return toBigInt(raw);
    case 'list':
      return Array.isArray(raw) ? raw.map((value) => String(value)).filter((value) => value.length > 0) : [];
    default:
      return typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
  }
}

export function readEntryRef(raw: unknown): EntryRef {
  if (Array.isArray(raw)) {
    return { source: toBigInt(raw[0]), entryUrl: String(raw[1] ?? '') };
  }
  const map = (raw ?? {}) as RawMap;
  return { source: toBigInt(map.source), entryUrl: String(map.entryUrl ?? map.url ?? '') };
}

export function writeEntryRef(ref: EntryRef): unknown {
  return [ref.source, ref.entryUrl];
}

export function readItemRef(raw: unknown): ItemRef {
  if (Array.isArray(raw)) {
    return {
      source: toBigInt(raw[0]),
      entryUrl: String(raw[1] ?? ''),
      itemUrl: String(raw[2] ?? ''),
    };
  }
  const map = (raw ?? {}) as RawMap;
  return {
    source: toBigInt(map.source),
    entryUrl: String(map.entryUrl ?? map.url ?? ''),
    itemUrl: String(map.itemUrl ?? ''),
  };
}

export function writeItemRef(ref: ItemRef): unknown {
  return [ref.source, ref.entryUrl, ref.itemUrl];
}

export function readField(raw: unknown): Field {
  const map = (raw ?? {}) as RawMap;
  const key = String(map.key ?? '');
  const value = readFieldValue(key, map.value);
  const time = toBigInt(map.time);
  return { key, value, hash: of(key, value), time };
}

export function writeField(field: Field): RawMap {
  return { key: field.key, value: field.value, hash: field.hash, time: field.time };
}

export function readPayload(raw: unknown): ItemPayload {
  const map = (raw ?? {}) as RawMap;
  const fields = Array.isArray(map.fields) ? (map.fields as unknown[]).map(readField) : [];
  return { ref: readItemRef(map.ref), fields };
}

export function writePayload(payload: ItemPayload): RawMap {
  return { ref: writeItemRef(payload.ref), fields: payload.fields.map(writeField) };
}

export function readItemState(raw: RawMap): ItemPayload {
  return readPayload(raw);
}

export function writeItemState(payload: ItemPayload): RawMap {
  return writePayload(payload);
}

export function readCategory(raw: RawMap): CategoryState {
  return {
    name: String(raw.name ?? ''),
    order: toBigInt(raw.order),
    flags: toBigInt(raw.flags),
  };
}

export function writeCategory(category: CategoryState): RawMap {
  return { name: category.name, order: category.order, flags: category.flags };
}

export function emptyRepoManifest(): RepoManifest {
  return { hash: 0n, entries: new Map(), categories: new Map(), deletes: new Map(), categoryDeletes: new Map() };
}

export function repoManifest(
  entries: Map<string, bigint>,
  categories: Map<string, bigint>,
  deletes: Map<string, bigint>,
  categoryDeletes: Map<string, bigint>,
): RepoManifest {
  const entryValues = [...entries.keys()].sort(strCompare).map((key) => entries.get(key) as bigint);
  const categoryValues = [...categories.keys()].sort(strCompare).map((key) => categories.get(key) as bigint);
  const deleteKeys = [...deletes.keys()].sort(strCompare);
  const categoryDeleteKeys = [...categoryDeletes.keys()].sort(strCompare);
  const hash = of(
    fold(entryValues),
    fold(categoryValues),
    fold(deleteKeys.map((key) => of(key, deletes.get(key) as bigint))),
    fold(categoryDeleteKeys.map((key) => of(key, categoryDeletes.get(key) as bigint))),
  );
  return { hash, entries, categories, deletes, categoryDeletes };
}

export function rootManifest(repos: Record<RepoName, RepoManifest>): SyncManifest {
  const names = Object.keys(repos).sort(strCompare);
  let root = 0n;
  const parts: bigint[] = [];
  for (const name of names) parts.push(of(name, repos[name].hash));
  root = fold(parts);
  return { root, repos };
}

export function isEmptyRepo(manifest: RepoManifest): boolean {
  return manifest.entries.size === 0
    && manifest.categories.size === 0
    && manifest.deletes.size === 0
    && manifest.categoryDeletes.size === 0;
}

export function entryManifestJson(hash: bigint, items: Iterable<ItemState> | null = null): unknown {
  if (items === null) return { hash };
  const map: Record<string, bigint> = {};
  for (const item of [...items].sort((left, right) =>
    strCompare(itemSyncKey(left.payload), itemSyncKey(right.payload)),
  )) {
    map[itemSyncKey(item.payload)] = item.hash;
  }
  return { hash, items: map };
}

export function repoManifestJson(manifest: RepoManifest): unknown {
  const entryHashes: Record<string, { hash: bigint }> = {};
  for (const [key, hash] of manifest.entries) entryHashes[key] = { hash };
  const categoryHashes: Record<string, bigint> = {};
  for (const [key, hash] of manifest.categories) categoryHashes[key] = hash;
  const entryDeletes: Record<string, bigint> = {};
  for (const [key, time] of manifest.deletes) entryDeletes[key] = time;
  const categoryDeletes: Record<string, bigint> = {};
  for (const [key, time] of manifest.categoryDeletes) categoryDeletes[key] = time;
  return {
    hash: manifest.hash,
    entries: { active: entryHashes, deleted: entryDeletes },
    categories: { active: categoryHashes, deleted: categoryDeletes },
  };
}

export function manifestJson(manifest: SyncManifest): unknown {
  return { root: manifest.root };
}

export function itemJson(item: Item): unknown {
  if (isItemState(item.payload)) {
    return { type: item.type, repo: item.repo, kind: item.kind, time: item.time, hash: item.hash, payload: writePayload(item.payload) };
  }
  if (isCategoryState(item.payload)) {
    return { type: item.type, repo: item.repo, kind: item.kind, time: item.time, hash: item.hash, payload: writeCategory(item.payload) };
  }
  if (isCategoryDeleteState(item.payload)) {
    return { type: item.type, repo: item.repo, kind: item.kind, time: item.time, hash: item.hash, payload: { name: item.payload.name } };
  }
  return { type: item.type, repo: item.repo, kind: item.kind, time: item.time, hash: item.hash, payload: { ref: writeEntryRef(item.payload.ref) } };
}

export function requestJson(request: SyncRequest): unknown {
  return {
    root: request.root,
    data: request.data.map(itemJson),
    cursor: request.cursor,
    ended: request.ended,
  };
}

export class RepoState {
  readonly entries = new Map<string, EntryState>();
  readonly categories = new Map<string, CategoryState>();
  readonly deletes = new Map<string, ItemDelete>();
  readonly categoryDeletes = new Map<string, CategoryDelete>();
  kind = 'item';

  constructor(readonly name: RepoName) {}

  entry(key: string): EntryState | undefined {
    return this.entries.get(key);
  }

  putEntry(entry: EntryState): void {
    this.entries.set(entryKey(entry.ref).toString(), entry);
  }

  putCategory(category: CategoryState): void {
    this.categories.set(category.name, category);
  }

  applyItems(items: ItemState[]): Map<string, ItemState[]> {
    const touched = new Map<string, ItemState[]>();
    const now = Date.now();
    for (const remote of items) {
      const key = entryKey(remote.payload.ref).toString();
      const tombstone = this.deletes.get(key);
      if (tombstone) {
        if (!isResurrection(remote, tombstone)) continue;
        this.deletes.delete(key);
      }
      const current = this.entries.get(key);
      const mergedItems = new Map(current?.items ?? []);
      const itemKey = itemSyncKey(remote.payload);
      const local = mergedItems.get(itemKey);
      const payload = local === undefined ? remote.payload : mergePayload(remote.payload, local.payload);
      const merged: ItemState = {
        type: ItemType.UPDATE,
        repo: remote.repo,
        kind: remote.kind,
        time: remote.time,
        hash: payloadHash(payload),
        payload,
      };
      mergedItems.set(itemSyncKey(payload), merged);
      this.kind = remote.kind;
      this.entries.set(key, {
        ref: current?.ref ?? { source: remote.payload.ref.source, entryUrl: remote.payload.ref.entryUrl },
        items: mergedItems,
        hash: entryHash(mergedItems.values()),
        time: now,
      });
      const bucket = touched.get(key) ?? [];
      bucket.push(merged);
      touched.set(key, bucket);
    }
    return touched;
  }

  applyCategories(categories: CategoryState[]): CategoryState[] {
    const added: CategoryState[] = [];
    for (const category of categories) {
      if (this.categoryDeletes.has(text(category.name).toString())) continue;
      if (this.categories.has(category.name)) continue;
      this.categories.set(category.name, category);
      added.push(category);
    }
    return added;
  }

  addDelete(deleteItem: ItemDelete): void {
    const key = entryKey(deleteItem.payload.ref).toString();
    const existing = this.deletes.get(key);
    if (!existing || deleteItem.time > existing.time) this.deletes.set(key, deleteItem);
    this.entries.delete(key);
  }

  addCategoryDelete(deleteItem: CategoryDelete): void {
    const key = text(deleteItem.payload.name).toString();
    const existing = this.categoryDeletes.get(key);
    if (!existing || deleteItem.time > existing.time) this.categoryDeletes.set(key, deleteItem);
    this.categories.delete(deleteItem.payload.name);
  }

  manifest(): RepoManifest {
    const entries = new Map<string, bigint>();
    for (const [key, entry] of this.entries) entries.set(key, entry.hash);
    const categories = new Map<string, bigint>();
    for (const name of [...this.categories.keys()].sort(strCompare)) {
      categories.set(text(name).toString(), text(name));
    }
    const deletes = new Map<string, bigint>();
    for (const [key, deleteItem] of this.deletes) deletes.set(key, BigInt(deleteItem.time));
    const categoryDeletes = new Map<string, bigint>();
    for (const [key, deleteItem] of this.categoryDeletes) {
      categoryDeletes.set(key, BigInt(deleteItem.time));
    }
    return repoManifest(entries, categories, deletes, categoryDeletes);
  }

  entryManifest(key: string): { hash: bigint; items: Map<string, bigint> } | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    const items = new Map<string, bigint>();
    for (const item of [...entry.items.values()].sort((left, right) =>
      strCompare(itemSyncKey(left.payload), itemSyncKey(right.payload)),
    )) {
      items.set(itemSyncKey(item.payload), item.hash);
    }
    return { hash: entry.hash, items };
  }

  entryItems(key: string): ItemState[] {
    const entry = this.entries.get(key);
    if (!entry) return [];
    return [...entry.items.values()].sort((left, right) =>
      strCompare(itemSyncKey(left.payload), itemSyncKey(right.payload)),
    );
  }

  allCategories(): CategoryState[] {
    return [...this.categories.values()].sort((left, right) => strCompare(left.name, right.name));
  }

  deletesFor(keys: Set<string> | null = null): ItemDelete[] {
    const values: ItemDelete[] = [];
    for (const [key, item] of this.deletes) {
      if (keys === null || keys.has(key)) values.push(item);
    }
    return values.sort((left, right) => {
      const a = entryKey(left.payload.ref);
      const b = entryKey(right.payload.ref);
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }

  categoryDeletesFor(): CategoryDelete[] {
    return [...this.categoryDeletes.values()].sort((left, right) =>
      strCompare(text(left.payload.name).toString(), text(right.payload.name).toString()),
    );
  }
}

export function writeEntry(entry: EntryState): RawMap {
  return {
    ref: writeEntryRef(entry.ref),
    time: entry.time,
    items: [...entry.items.values()].map((item) => ({
      kind: item.kind,
      time: item.time,
      payload: writePayload(item.payload),
    })),
  };
}

export function readEntry(raw: RawMap): EntryState {
  const items = new Map<string, ItemState>();
  const list = Array.isArray(raw.items) ? (raw.items as RawMap[]) : [];
  for (const item of list) {
    const payload = readPayload(item.payload);
    if (String(item.kind ?? '') === ENTRY_KIND) continue;
    const state: ItemState = {
      type: ItemType.UPDATE,
      repo: '',
      kind: String(item.kind ?? ''),
      time: toNumber(item.time, 0),
      hash: payloadHash(payload),
      payload,
    };
    items.set(itemSyncKey(payload), state);
  }
  return {
    ref: readEntryRef(raw.ref),
    items,
    hash: entryHash(items.values()),
    time: toNumber(raw.time, 0),
  };
}

export function entryDebug(key: string): string {
  return debug(BigInt(key));
}
