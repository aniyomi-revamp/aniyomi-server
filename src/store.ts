import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import JSONbig from 'json-bigint';
import { 
    entryKey, 
    isCategoryItem, 
    readCategory, 
    readEntry, 
    writeCategory, 
    writeEntry, 
    type EntryState, 
    type Item 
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
    tombstones: string[];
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

    constructor(
        private readonly rootDir: string,
        private readonly log: (message: string) => void = () => { },
    ) { }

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
            if (isCategoryItem(item)) {
                this.markCategory(item.repo, item.payload.name);
            } else {
                this.markEntry(item.repo, entryKey(item.payload.entry).toString());
            }
        }
    }

    markDirty(): void {
        for (const [name, repo] of this.repos) {
            this.dirtyRepos.add(name);
            for (const key of repo.entries.keys()) this.markEntry(name, key);
            for (const key of repo.categories.keys()) this.markCategory(name, key);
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
                await this.writeMeta(name, repo.kind, repo.tombstones);
                for (const key of entries.get(name) ?? []) {
                    const entry = repo.entries.get(key);
                    if (entry) {
                        await this.writeEntry(name, key, entry);
                    } else {
                        await this.removeDir(this.entryDir(name, key));
                    }
                }
                for (const key of categories.get(name) ?? []) {
                    const category = repo.categories.get(key);
                    if (category) {
                        await this.writeJson(this.categoryFile(name, key), writeCategory(category));
                    } else {
                        await this.removeFile(this.categoryFile(name, key));
                    }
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
        return join(this.repoDir(repo), ENTRY_DIR, keyHex(key));
    }

    private entryMetaFile(repo: string, key: string): string {
        return join(this.entryDir(repo, key), META_FILE);
    }

    private itemsDir(repo: string, key: string): string {
        return join(this.entryDir(repo, key), 'items');
    }

    private itemFile(repo: string, key: string, url: string): string {
        return join(this.itemsDir(repo, key), `${debug(text(url))}.json`);
    }

    private categoryFile(repo: string, key: string): string {
        return join(this.repoDir(repo), CATEGORY_DIR, `${encodeURIComponent(key)}.json`);
    }

    private metaFile(repo: string): string {
        return join(this.repoDir(repo), META_FILE);
    }

    private async loadDevices(): Promise<void> {
        const raw = await this.readFileOrNull(join(this.rootDir, DEVICES_FILE));
        if (raw === null) return;
        const parsed = parseJson64(raw) as DevicesFile;
        for (const device of parsed.devices ?? []) {
            this.devices.set(device.fingerprint, device);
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
            const repo = repoFor(this.repos, decodeURIComponent(dir));
            const metaRaw = await this.readFileOrNull(join(this.rootDir, REPOS_DIR, dir, META_FILE));
            if (metaRaw !== null) {
                const meta = parseJson64(metaRaw) as RepoMeta;
                if (meta.kind) repo.kind = meta.kind;
                for (const tombstone of meta.tombstones ?? []) repo.tombstones.push(BigInt(tombstone));
            }
            for (const raw of await this.readJsonDir(join(this.rootDir, REPOS_DIR, dir, CATEGORY_DIR))) {
                repo.putCategory(readCategory(raw as Record<string, unknown>));
            }
            for (const entryDir of await this.listDirs(join(this.rootDir, REPOS_DIR, dir, ENTRY_DIR))) {
                const loaded = await this.readEntry(entryDir);
                if (loaded) repo.putEntry(loaded);
            }
            this.log(`repo ${repo.kind}: ${repo.entries.size} entry(ies), ${repo.categories.size} category(ies)`);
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

    private async listDirs(dir: string): Promise<string[]> {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
        if (!entries) return [];
        return entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));
    }

    private async readEntry(dir: string): Promise<EntryState | null> {
        const metaRaw = await this.readFileOrNull(join(dir, META_FILE));
        if (metaRaw === null) return null;
        const meta = parseJson64(metaRaw) as { ref?: unknown; time?: unknown };
        const items = ((await this.readJsonDir(join(dir, 'items'))) as Record<string, unknown>[]).map(
            (item) => ({ entry: meta.ref, ...item }),
        );
        return readEntry({ ref: meta.ref, time: meta.time, items });
    }

    private async writeEntry(repo: string, key: string, entry: EntryState): Promise<void> {
        const raw = writeEntry(entry);
        await this.writeJson(this.entryMetaFile(repo, key), { ref: raw.ref, time: raw.time });
        const keep = new Set<string>();
        for (const source of raw.items as Record<string, unknown>[]) {
            const { entry: _ref, ...item } = source;
            const url = String(item.url ?? '');
            const file = `${debug(text(url))}.json`;
            keep.add(file);
            await this.writeJson(join(this.itemsDir(repo, key), file), item);
        }
        const existing = await readdir(this.itemsDir(repo, key)).catch(() => null);
        for (const file of existing ?? []) {
            if (file.endsWith('.json') && !keep.has(file)) await this.removeFile(join(this.itemsDir(repo, key), file));
        }
    }

    private async readFileOrNull(path: string): Promise<string | null> {
        try {
            return await readFile(path, 'utf8');
        } catch {
            return null;
        }
    }

    private async writeDevices(): Promise<void> {
        const payload: DevicesFile = { version: 1, devices: this.listDevices() };
        await this.writeJson(join(this.rootDir, DEVICES_FILE), payload);
    }

    private async writeMeta(repo: string, kind: string, tombstones: bigint[]): Promise<void> {
        const payload: RepoMeta = { kind, tombstones: tombstones.map(String) };
        await this.writeJson(this.metaFile(repo), payload);
    }

    private async writeJson(path: string, value: unknown): Promise<void> {
        await mkdir(dirname(path), { recursive: true });
        const temp = `${path}.tmp`;
        await writeFile(temp, `${big.stringify(value, null, 2)}\n`, 'utf8');
        await rename(temp, path);
    }

    private async removeFile(path: string): Promise<void> {
        try {
            await unlink(path);
        } catch {
            return;
        }
    }

    private async removeDir(path: string): Promise<void> {
        try {
            await rm(path, { recursive: true, force: true });
        } catch {
            return;
        }
    }
}
