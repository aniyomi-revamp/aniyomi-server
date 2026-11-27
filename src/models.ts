import { Dbl, compare, fold, of, text } from './hash.js';

export type RawMap = Record<string, unknown>;

export type RepoName = string;

export type ItemKind = string;

export interface EntryRef {
  source: bigint;
  url: string;
  title: string;
}

export interface ItemState {
  entry: EntryRef;
  url: string;
  number: number;
  flags: Record<string, boolean>;
  values: Record<string, bigint>;
  times: Record<string, bigint>;
}

export interface CategoryState {
  name: string;
  order: bigint;
  flags: bigint;
}

export interface EntryState {
  ref: EntryRef;
  items: Map<string, ItemState>;
  hash: bigint;
  time: number;
}

export interface ItemOf<P> {
  repo: RepoName;
  kind: ItemKind;
  time: number;
  hash: bigint;
  payload: P;
}

export type Item = ItemOf<ItemState> | ItemOf<CategoryState>;

export interface RepoManifest {
  hash: bigint;
  entries: Map<string, bigint>;
  categories: Map<string, bigint>;
  tombstones: bigint[];
}

export interface SyncManifest {
  root: bigint;
  repos: Record<RepoName, RepoManifest>;
}

export interface SyncRequest {
  root: bigint;
  data: Item[];
}

export function isItemState(payload: unknown): payload is ItemState {
  if (!payload || typeof payload !== 'object') return false;
  const map = payload as RawMap;
  return typeof map.url === 'string' && map.entry !== undefined && map.entry !== null;
}

export function isCategoryState(payload: unknown): payload is CategoryState {
  if (!payload || typeof payload !== 'object') return false;
  return typeof (payload as RawMap).name === 'string';
}

export function isCategoryItem(item: Item): item is ItemOf<CategoryState> {
  return isCategoryState(item.payload);
}

export function itemOf(repo: RepoName, kind: ItemKind, time: number, payload: ItemState): Item {
  return { repo, kind, time, hash: itemHash(payload), payload };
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

export function readEntryRef(raw: unknown): EntryRef {
  const map = (raw ?? {}) as RawMap;
  return {
    source: toBigInt(map.source),
    url: String(map.url ?? ''),
    title: String(map.title ?? ''),
  };
}

export function writeEntryRef(ref: EntryRef): RawMap {
  return { source: ref.source, url: ref.url, title: ref.title };
}

export function readFlags(raw: unknown): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as RawMap)) {
      if (typeof value === 'boolean') result[key] = value;
    }
  }
  return result;
}

export function readBigInts(raw: unknown): Record<string, bigint> {
  const result: Record<string, bigint> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as RawMap)) {
      result[key] = toBigInt(value);
    }
  }
  return result;
}

export function readItemState(raw: RawMap): ItemState {
  return {
    entry: readEntryRef(raw.entry),
    url: String(raw.url ?? ''),
    number: toNumber(raw.number, -1),
    flags: readFlags(raw.flags),
    values: readBigInts(raw.values),
    times: readBigInts(raw.times),
  };
}

export function writeItemState(item: ItemState): RawMap {
  return {
    entry: writeEntryRef(item.entry),
    url: item.url,
    number: item.number,
    flags: item.flags,
    values: item.values,
    times: item.times,
  };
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

export function entryKey(ref: EntryRef): bigint {
  return of(ref.source, ref.url);
}

export function categoryHash(category: CategoryState): bigint {
  return text(category.name);
}

function fieldHashes(values: Record<string, boolean | bigint>): bigint[] {
  return Object.keys(values)
    .sort()
    .map((key) => of(key, values[key]));
}

export function itemHash(item: ItemState): bigint {
  return of(new Dbl(item.number), fold(fieldHashes(item.flags)), fold(fieldHashes(item.values)));
}

export function payloadHash(payload: ItemState | CategoryState): bigint {
  return isItemState(payload) ? itemHash(payload) : categoryHash(payload);
}

export function itemHashOf(item: Item): bigint {
  return payloadHash(item.payload);
}

export function entryHash(items: Iterable<ItemState>): bigint {
  const ordered = [...items].sort((left, right) => left.number - right.number);
  return fold(ordered.map(itemHash));
}

export function itemKey(item: Item): string {
  if (isCategoryItem(item)) return `category:${item.payload.name}`;
  return `${item.repo}:${entryKey(item.payload.entry).toString()}:${item.payload.url}`;
}

function maxBig(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

export function mergeItem(local: ItemState | undefined, remote: ItemState): ItemState {
  if (!local) return remote;

  const flags: Record<string, boolean> = { ...local.flags };
  for (const [field, value] of Object.entries(remote.flags)) {
    const remoteTime = remote.times[field] ?? 0n;
    const localTime = local.times[field] ?? 0n;
    if (remoteTime > localTime) {
      flags[field] = value;
    } else if (remoteTime === localTime) {
      flags[field] = (local.flags[field] ?? false) || value;
    }
  }

  const values: Record<string, bigint> = { ...local.values };
  for (const [field, value] of Object.entries(remote.values)) {
    const remoteTime = remote.times[field] ?? 0n;
    const localTime = local.times[field] ?? 0n;
    if (remoteTime > localTime) {
      values[field] = value;
    } else {
      values[field] = maxBig(local.values[field] ?? 0n, value);
    }
  }

  const times: Record<string, bigint> = { ...local.times };
  for (const [field, value] of Object.entries(remote.times)) {
    times[field] = maxBig(local.times[field] ?? 0n, value);
  }

  return {
    entry: local.entry,
    url: local.url,
    number: remote.number >= 0 ? remote.number : local.number,
    flags,
    values,
    times,
  };
}

export function emptyRepoManifest(): RepoManifest {
  return { hash: 0n, entries: new Map(), categories: new Map(), tombstones: [] };
}

export function repoManifest(
  entries: Map<string, bigint>,
  categories: Map<string, bigint>,
  tombstones: bigint[] = [],
): RepoManifest {
  const entryValues = [...entries.entries()]
    .sort(([left], [right]) => compare(BigInt(left), BigInt(right)))
    .map(([, hash]) => hash);
  const categoryValues = [...categories.entries()]
    .sort(([left], [right]) => compare(BigInt(left), BigInt(right)))
    .map(([, hash]) => hash);
  const sortedTombstones = [...tombstones].sort(compare);
  return {
    hash: of(fold(entryValues), fold(categoryValues), fold(sortedTombstones)),
    entries,
    categories,
    tombstones: sortedTombstones,
  };
}

export function rootManifest(repos: Record<RepoName, RepoManifest>): SyncManifest {
  const names = Object.keys(repos).sort();
  const sorted: Record<RepoName, RepoManifest> = {};
  const parts: bigint[] = [];
  for (const name of names) {
    sorted[name] = repos[name];
    parts.push(of(name, repos[name].hash));
  }
  return { root: fold(parts), repos: sorted };
}

export function isEmptyRepo(manifest: RepoManifest): boolean {
  return manifest.entries.size === 0
    && manifest.categories.size === 0
    && manifest.tombstones.length === 0;
}

export function manifestJson(manifest: SyncManifest): unknown {
  const repos: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(manifest.repos))
    repos[name] = {
      hash: repo.hash,
      entries: Object.fromEntries(repo.entries),
      categories: Object.fromEntries(repo.categories),
      tombstones: repo.tombstones,
    };
  return { root: manifest.root, repos };
}

export class RepoState {
  readonly entries = new Map<string, EntryState>();
  readonly categories = new Map<string, CategoryState>();
  readonly tombstones: bigint[] = [];
  kind = 'item';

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
    for (const remote of items) {
      const key = entryKey(remote.entry).toString();
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { ref: remote.entry, items: new Map(), hash: 0n, time: 0 };
        this.entries.set(key, entry);
      }
      const merged = mergeItem(entry.items.get(remote.url), remote);
      entry.items.set(merged.url, merged);
      entry.hash = entryHash(entry.items.values());
      entry.time = Date.now();
      const bucket = touched.get(key) ?? [];
      bucket.push(merged);
      touched.set(key, bucket);
    }
    return touched;
  }

  applyCategories(categories: CategoryState[]): CategoryState[] {
    const added: CategoryState[] = [];
    for (const category of categories) {
      if (!this.categories.has(category.name)) {
        this.categories.set(category.name, category);
        added.push(category);
      }
    }
    return added;
  }

  manifest(): RepoManifest {
    const entries = new Map<string, bigint>();
    for (const [key, entry] of this.entries) {
      entries.set(key, entry.hash);
    }
    const categories = new Map<string, bigint>();
    for (const [key, category] of this.categories) {
      categories.set(key, categoryHash(category));
    }
    return repoManifest(entries, categories, this.tombstones);
  }

  entryStatesFor(keys: Iterable<string>): EntryState[] {
    const result: EntryState[] = [];
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) result.push(entry);
    }
    return result;
  }

  allEntries(): EntryState[] {
    return [...this.entries.values()];
  }

  allCategories(): CategoryState[] {
    return [...this.categories.values()];
  }
}

export function writeEntry(entry: EntryState): RawMap {
  return {
    ref: writeEntryRef(entry.ref),
    time: entry.time,
    items: [...entry.items.values()].map(writeItemState),
  };
}

export function readEntry(raw: RawMap): EntryState {
  const items = new Map<string, ItemState>();
  const list = Array.isArray(raw.items) ? (raw.items as RawMap[]) : [];
  for (const item of list) {
    const state = readItemState(item);
    if (state.url.length === 0) continue;
    items.set(state.url, state);
  }
  return {
    ref: readEntryRef(raw.ref),
    items,
    hash: entryHash(items.values()),
    time: toNumber(raw.time, 0),
  };
}
