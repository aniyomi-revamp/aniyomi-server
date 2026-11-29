import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import JSONbig from 'json-bigint';
import {
  Item,
  ItemType,
  RawMap,
  RepoState,
  categoryDeleteItemOf,
  deleteItemOf,
  entryHash,
  entryKey,
  isCategoryDeleteState,
  isCategoryState,
  isDeleteState,
  isItemState,
  itemFileName,
  itemSyncKey,
  payloadHash,
  readCategory,
  readEntryRef,
  readField,
  readPayload,
  toNumber,
  writeCategory,
  writeEntryRef,
  writePayload,
  type EntryState,
  type ItemPayload,
  type ItemState,
} from './models.js';
import { debug, text } from './hash.js';
import { parseJson64 } from './json64.js';
import { createRepos, repoFor, type Repos } from './state.js';

const big = JSONbig({ useNativeBigInt: true, storeAsString: false });

const DEVICES_FILE = 'devices.json';
const REPOS_DIR = 'repos';
const ENTRY_DIR = 'entries';
const CATEGORY_DIR = 'categories';
const META_FILE = 'meta.json';
const SAVE_DELAY_MS = 500;

function keyHex(key: string): string {
  return debug(BigInt(key));
}

function itemFolder(kind: string): string {
  return kind.length > 0 && /^[a-z0-9_-]+$/i.test(kind) ? kind : 'item';
}

const ROOT_ITEM_KIND = 'entry';
const ITEM_KIND = 'item';

export interface DeviceRecord {
  fingerprint: string;
  publicKey: string;
  name: string;
  type: string;
  createdAt: number;
  lastSeen: number;
}

interface DevicesFile {
  version: number;
  devices: DeviceRecord[];
}

interface RepoMeta {
  kind: string;
  state?: string;
  time?: number;
}

export class Store {
  readonly repos: Repos = createRepos();
  readonly devices = new Map<string, DeviceRecord>();

  private saveTimer: NodeJS.Timeout | null = null;
  private saving = false;
  private dirty = false;
  private devicesDirty = false;
  private readonly dirtyRepos = new Set<string>();
  private readonly dirtyEntries = new Map<string, Set<string>>();
  private readonly dirtyCategories = new Map<string, Set<string>>();
  private readonly repoTimes = new Map<string, number>();
  private readonly categoryTimes = new Map<string, number>();

  constructor(
    private readonly rootDir: string,
    private readonly log: (message: string) => void = () => {},
  ) {}

  async load(): Promise<void> {
    await this.loadDevices();
    await this.loadRepos();
    this.log(`loaded ${this.repos.size} repo(s), ${this.devices.size} device(s) from ${this.rootDir}`);
  }

  touchDevice(record: Omit<DeviceRecord, 'createdAt' | 'lastSeen'>): DeviceRecord {
    const existing = this.devices.get(record.fingerprint);
    const now = Date.now();
    const updated: DeviceRecord = existing
      ? { ...existing, name: record.name || existing.name, type: record.type || existing.type, lastSeen: now }
      : { ...record, createdAt: now, lastSeen: now };
    this.devices.set(record.fingerprint, updated);
    if (!existing) this.log(`registered device ${updated.fingerprint} (${updated.name || 'unnamed'})`);
    this.devicesDirty = true;
    this.scheduleSave();
    return updated;
  }

  listDevices(): DeviceRecord[] {
    return [...this.devices.values()].sort((left, right) => right.lastSeen - left.lastSeen);
  }

  markChanged(items: Item[]): void {
    for (const item of items) {
      const payload = item.payload as unknown;
      if (isCategoryState(payload) || isCategoryDeleteState(payload)) {
        this.markCategory(item.repo, (payload as { name: string }).name);
      } else if (isDeleteState(payload)) {
        this.markEntry(item.repo, entryKey(payload.ref).toString());
      } else if (isItemState(payload)) {
        this.markEntry(item.repo, entryKey(payload.ref).toString());
      }
    }
  }

  markDirty(): void {
    for (const [name, repo] of this.repos) {
      this.dirtyRepos.add(name);
      for (const key of repo.entries.keys()) this.markEntry(name, key);
      for (const deleteItem of repo.deletes.values()) {
        this.markEntry(name, entryKey(deleteItem.payload.ref).toString());
      }
      for (const category of repo.categories.keys()) this.markCategory(name, category);
      for (const deleteItem of repo.categoryDeletes.values()) this.markCategory(name, deleteItem.payload.name);
    }
    this.devicesDirty = true;
    this.scheduleSave();
  }

  private markEntry(repo: string, key: string): void {
    const bucket = this.dirtyEntries.get(repo) ?? new Set<string>();
    bucket.add(key);
    this.dirtyEntries.set(repo, bucket);
    this.dirtyRepos.add(repo);
    this.scheduleSave();
  }

  private markCategory(repo: string, key: string): void {
    const bucket = this.dirtyCategories.get(repo) ?? new Set<string>();
    bucket.add(key);
    this.dirtyCategories.set(repo, bucket);
    this.dirtyRepos.add(repo);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, SAVE_DELAY_MS);
  }

  async flush(): Promise<void> {
    if (this.saving || !this.dirty) return;
    this.saving = true;
    this.dirty = false;

    const devicesDirty = this.devicesDirty;
    const repos = [...this.dirtyRepos];
    const entries = new Map([...this.dirtyEntries].map(([name, keys]) => [name, [...keys]]));
    const categories = new Map([...this.dirtyCategories].map(([name, keys]) => [name, [...keys]]));
    this.devicesDirty = false;
    this.dirtyRepos.clear();
    this.dirtyEntries.clear();
    this.dirtyCategories.clear();

    try {
      if (devicesDirty) await this.writeDevices();
      for (const name of repos) {
        const repo = this.repos.get(name);
        if (!repo) continue;
        await this.writeMeta(name, repo);
        for (const key of entries.get(name) ?? []) {
          const entry = repo.entries.get(key);
          if (entry) {
            await this.writeEntry(name, key, entry);
            continue;
          }
          const deleteItem = repo.deletes.get(key);
          if (deleteItem) {
            await this.writeJson(this.entryMetaFile(name, key), {
              ref: writeEntryRef(deleteItem.payload.ref),
              state: 'deleted',
              time: deleteItem.time,
            });
            await this.removeEntryItems(name, key);
            continue;
          }
          await this.removeDir(this.entryDir(name, key));
        }
        for (const key of categories.get(name) ?? []) {
          const category = repo.categories.get(key);
          if (category) {
            await this.writeJson(this.categoryFile(name, key), {
              ...writeCategory(category),
              state: 'active',
              time: this.categoryTime(name, key),
            });
            continue;
          }
          const deleteItem = repo.categoryDeletes.get(text(key).toString());
          if (!deleteItem) {
            await this.removeFile(this.categoryFile(name, key));
            continue;
          }
          await this.writeJson(this.categoryFile(name, key), {
            name: key,
            state: 'deleted',
            time: deleteItem.time,
          });
        }
      }
    } catch (error) {
      this.devicesDirty = devicesDirty;
      for (const name of repos) this.dirtyRepos.add(name);
      for (const [name, keys] of entries) {
        const bucket = this.dirtyEntries.get(name) ?? new Set<string>();
        for (const key of keys) bucket.add(key);
        this.dirtyEntries.set(name, bucket);
      }
      for (const [name, keys] of categories) {
        const bucket = this.dirtyCategories.get(name) ?? new Set<string>();
        for (const key of keys) bucket.add(key);
        this.dirtyCategories.set(name, bucket);
      }
      this.dirty = true;
      this.log(`could not persist state: ${String(error)}`);
    } finally {
      this.saving = false;
      if (this.dirty) this.scheduleSave();
    }
  }

  async close(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.flush();
  }

  private repoDir(repo: string): string {
    return join(this.rootDir, REPOS_DIR, encodeURIComponent(repo));
  }

  private entryDir(repo: string, key: string): string {
    return join(this.repoDir(repo), ROOT_ITEM_KIND, keyHex(key));
  }

  private entryMetaFile(repo: string, key: string): string {
    return join(this.entryDir(repo, key), META_FILE);
  }

  private categoryFile(repo: string, key: string): string {
    return join(this.repoDir(repo), CATEGORY_DIR, `${debug(text(key))}.json`);
  }

  private metaFile(repo: string): string {
    return join(this.repoDir(repo), META_FILE);
  }

  private categoryTime(repo: string, key: string): number {
    const id = `${repo}|${key}`;
    const known = this.categoryTimes.get(id);
    if (known !== undefined) return known;
    const now = Date.now();
    this.categoryTimes.set(id, now);
    return now;
  }

  private repoTime(repo: string): number {
    const known = this.repoTimes.get(repo);
    if (known !== undefined) return known;
    const now = Date.now();
    this.repoTimes.set(repo, now);
    return now;
  }

  private async loadDevices(): Promise<void> {
    const raw = await this.readFileOrNull(join(this.rootDir, DEVICES_FILE));
    if (raw === null) return;
    try {
      const parsed = parseJson64(raw) as DevicesFile;
      for (const device of parsed.devices ?? []) {
        this.devices.set(device.fingerprint, device);
      }
    } catch (error) {
      this.log(`could not read ${DEVICES_FILE}: ${String(error)}`);
    }
  }

  private async loadRepos(): Promise<void> {
    let names: string[];
    try {
      const entries = await readdir(join(this.rootDir, REPOS_DIR), { withFileTypes: true });
      names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      return;
    }
    for (const dir of names) {
      const name = decodeURIComponent(dir);
      const repo = repoFor(this.repos, name);      const metaRaw = await this.readFileOrNull(join(this.rootDir, REPOS_DIR, dir, META_FILE));
      if (metaRaw !== null) {
        try {
          const meta = parseJson64(metaRaw) as RepoMeta;
          if (meta.kind) repo.kind = meta.kind === ROOT_ITEM_KIND ? ROOT_ITEM_KIND : ITEM_KIND;
          if (typeof meta.time === 'number') this.repoTimes.set(name, meta.time);
        } catch (error) {
          this.log(`could not read meta of ${name}: ${String(error)}`);
        }
      }
      for (const raw of await this.readJsonDir(join(this.rootDir, REPOS_DIR, dir, CATEGORY_DIR))) {
        const map = raw as RawMap;
        const categoryName = String(map.name ?? '');
        if (categoryName.length === 0) continue;
        const state = typeof map.state === 'string' ? map.state : 'active';
        const time = toNumber(map.time, 0);
        if (state === 'deleted') {
          repo.addCategoryDelete(categoryDeleteItemOf(name, time, categoryName));
          continue;
        }
        repo.putCategory(readCategory(map));
        if (time > 0) this.categoryTimes.set(`${name}|${categoryName}`, time);
      }
      await this.loadEntries(join(this.rootDir, REPOS_DIR, dir), name, repo);
      this.log(`repo ${repo.kind}: ${repo.entries.size} entry(ies), ${repo.categories.size} category(ies)`);
    }
  }

  private async loadEntries(repoDir: string, name: string, repo: RepoState): Promise<void> {
    const entriesDir = join(repoDir, ROOT_ITEM_KIND);
    for (const child of await readdir(entriesDir, { withFileTypes: true }).catch(() => [])) {
      if (!child.isDirectory()) continue;
      const entryDir = join(entriesDir, child.name);
      const metaRaw = await this.readFileOrNull(join(entryDir, META_FILE));
      if (metaRaw === null) continue;
      let meta: RawMap;
      try {
        meta = parseJson64(metaRaw) as RawMap;
      } catch (error) {
        this.log(`could not read ${child.name}/${META_FILE}: ${String(error)}`);
        continue;
      }
      const time = toNumber(meta.time, 0);
      if (meta.state === 'deleted') {
        repo.addDelete(deleteItemOf(name, repo.kind, time, readEntryRef(meta.ref)));
        continue;
      }
      const items = new Map<string, ItemState>();
      const rootFields = Array.isArray(meta.fields) ? (meta.fields as unknown[]) : [];
      if (rootFields.length > 0) {
        const entryRef = readEntryRef(meta.ref);
        const ref = { ...entryRef, itemUrl: entryRef.entryUrl };
        const payload: ItemPayload = { ref, fields: rootFields.map(readField) };
        items.set(itemSyncKey(payload), {
          type: ItemType.UPDATE,
          repo: name,
          kind: ROOT_ITEM_KIND,
          time,
          hash: payloadHash(payload),
          payload,
        });
      }
      for (const folder of await readdir(entryDir, { withFileTypes: true }).catch(() => [])) {
        if (!folder.isDirectory()) continue;
        for (const raw of await this.readJsonDir(join(entryDir, folder.name))) {
          const map = raw as RawMap;
          const payload = readPayload(map);
          items.set(itemSyncKey(payload), {
            type: ItemType.UPDATE,
            repo: name,
            kind: typeof map.kind === 'string' && map.kind.length > 0 ? map.kind : ITEM_KIND,
            time: toNumber(map.time, 0),
            hash: payloadHash(payload),
            payload,
          });
        }
      }
      repo.putEntry({
        ref: readEntryRef(meta.ref),
        items,
        hash: entryHash(items.values()),
        time,
      });
    }
  }

  private async readJsonDir(dir: string): Promise<unknown[]> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return [];
    const values: unknown[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        values.push(...(await this.readJsonDir(join(dir, entry.name))));
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      const raw = await this.readFileOrNull(join(dir, entry.name));
      if (raw === null) continue;
      try {
        values.push(parseJson64(raw));
      } catch (error) {
        this.log(`skipping ${entry.name}: ${String(error)}`);
      }
    }
    return values;
  }

  private async writeDevices(): Promise<void> {
    await this.writeJson(join(this.rootDir, DEVICES_FILE), {
      version: 1,
      devices: [...this.devices.values()],
    });
  }

  private async writeMeta(repo: string, state: RepoState): Promise<void> {
    await this.writeJson(this.metaFile(repo), {
      kind: state.kind,
      state: 'active',
      time: this.repoTime(repo),
    });
  }

  private async writeEntry(repo: string, key: string, entry: EntryState): Promise<void> {
    const root = [...entry.items.values()].find((item) => item.kind === ROOT_ITEM_KIND);
    await this.writeJson(this.entryMetaFile(repo, key), {
      ref: writeEntryRef(entry.ref),
      state: 'active',
      time: entry.time,
      fields: root ? (writePayload(root.payload) as RawMap).fields : [],
    });
    await this.writeEntryItems(repo, key, entry);
  }

  private async writeEntryItems(repo: string, key: string, entry: EntryState): Promise<void> {
    const byKind = new Map<string, Map<string, RawMap>>();
    for (const item of entry.items.values()) {
      if (item.kind === ROOT_ITEM_KIND) continue;
      const folder = itemFolder(item.kind);
      const bucket = byKind.get(folder) ?? new Map<string, RawMap>();
      bucket.set(`${itemFileName(item.payload)}.json`, {
        ...(writePayload(item.payload) as RawMap),
        kind: item.kind,
        time: item.time,
      });
      byKind.set(folder, bucket);
    }
    const entryDir = this.entryDir(repo, key);
    for (const child of await readdir(entryDir, { withFileTypes: true }).catch(() => [])) {
      if (!child.isDirectory()) continue;
      if (!byKind.has(child.name)) await this.removeDir(join(entryDir, child.name));
    }
    for (const [folder, files] of byKind) {
      const full = join(entryDir, folder);
      for (const name of await readdir(full).catch(() => [])) {
        if (!files.has(name)) await this.removeFile(join(full, name));
      }
      for (const [name, value] of files) await this.writeJson(join(full, name), value);
    }
  }

  private async removeEntryItems(repo: string, key: string): Promise<void> {
    const entryDir = this.entryDir(repo, key);
    for (const child of await readdir(entryDir, { withFileTypes: true }).catch(() => [])) {
      if (child.isDirectory()) await this.removeDir(join(entryDir, child.name));
    }
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    await writeFile(temp, `${big.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  }

  private async readFileOrNull(file: string): Promise<string | null> {
    try {
      return await readFile(file, 'utf8');
    } catch {
      return null;
    }
  }

  private async removeDir(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true });
  }

  private async removeFile(file: string): Promise<void> {
    await unlink(file).catch(() => {});
  }
}
