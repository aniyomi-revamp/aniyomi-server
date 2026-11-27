import {
  RepoState,
  categoryHash,
  entryKey,
  isCategoryItem,
  isItemState,
  itemHash,
  itemOf,
  rootManifest,
  type Item,
  type ItemOf,
  type CategoryState,
  type ItemState,
  type RepoManifest,
  type RepoName,
  type SyncManifest,
  type SyncRequest,
} from './models.js';

export type Repos = Map<RepoName, RepoState>;

export function createRepos(): Repos {
  return new Map();
}

export function repoFor(repos: Repos, name: RepoName): RepoState {
  let repo = repos.get(name);
  if (!repo) {
    repo = new RepoState();
    repos.set(name, repo);
  }
  return repo;
}

export function manifestOf(repos: Repos): SyncManifest {
  const manifests: Record<RepoName, RepoManifest> = {};
  for (const [name, repo] of repos) {
    manifests[name] = repo.manifest();
  }
  return rootManifest(manifests);
}

export function applyItems(repos: Repos, items: Item[]): Item[] {
  const changed: Item[] = [];
  const now = Date.now();

  const byRepo = new Map<RepoName, Item[]>();
  for (const item of items) {
    const bucket = byRepo.get(item.repo) ?? [];
    bucket.push(item);
    byRepo.set(item.repo, bucket);
  }

  for (const [name, repoItems] of byRepo) {
    const repo = repoFor(repos, name);
    const states = repoItems.filter((item) => isItemState(item.payload));
    if (states.length > 0) {
      repo.kind = states[0].kind;
      const touched = repo.applyItems(states.map((item) => item.payload as ItemState));
      for (const [key, merged] of touched) {
        if (!repo.entry(key)) continue;
        for (const state of merged) {
          changed.push(itemOf(name, repo.kind, now, state));
        }
      }
    }

    const categories = repoItems.filter(isCategoryItem).map((item) => item.payload);    if (categories.length > 0) {
      const kind = repoItems.find(isCategoryItem)?.kind ?? 'category';
      for (const category of repo.applyCategories(categories)) {
        changed.push({ repo: name, kind, time: now, hash: categoryHash(category), payload: category });
      }
    }  }

  return changed;
}

export function requestFor(repos: Repos, request: SyncRequest): SyncRequest {
  const root = manifestOf(repos).root;
  if (request.data.length === 0) {
    return { root, data: allItems(repos) };
  }

  const keys = new Map<RepoName, Set<string>>();
  for (const item of request.data) {
    if (!isItemState(item.payload)) continue;
    const bucket = keys.get(item.repo) ?? new Set<string>();
    bucket.add(entryKey(item.payload.entry).toString());
    keys.set(item.repo, bucket);
  }

  const data: Item[] = [];
  for (const [name, entryKeys] of keys) {
    data.push(...itemsOf(repos, name, entryKeys));
  }
  data.push(...categoryItems(repos));
  return { root, data };
}

export function fullRequest(repos: Repos): SyncRequest {
  return { root: manifestOf(repos).root, data: allItems(repos) };
}

export function deltaFor(repos: Repos, remote: SyncManifest): SyncRequest {
  const data: Item[] = [];
  for (const [name, repo] of repos) {
    const remoteRepo = remote.repos[name];
    const keys = new Set([...repo.entries.keys(), ...(remoteRepo ? remoteRepo.entries.keys() : [])]);
    const differing = new Set<string>();
    for (const key of keys) {
      const local = repo.entry(key)?.hash ?? 0n;
      const other = remoteRepo?.entries.get(key) ?? 0n;
      if (local !== other) differing.add(key);
    }
    data.push(...itemsOf(repos, name, differing));
  }
  return { root: manifestOf(repos).root, data };
}

export function allItems(repos: Repos): Item[] {
  const data: Item[] = [];
  for (const [name, repo] of repos) {
    data.push(...itemsOf(repos, name, repo.entries.keys()));
  }
  data.push(...categoryItems(repos));
  return data;
}

function itemsOf(repos: Repos, name: RepoName, keys: Iterable<string>): Item[] {
  const repo = repos.get(name);
  if (!repo) return [];
  const now = Date.now();
  const data: Item[] = [];
  for (const entry of repo.entryStatesFor(keys)) {
    for (const state of entry.items.values()) {
      data.push(itemOf(name, repo.kind, now, state));
    }
  }
  return data;
}

function categoryItems(repos: Repos): Item[] {
  const now = Date.now();
  const data: Item[] = [];
  for (const [name, repo] of repos) {
    for (const category of repo.allCategories()) {
      data.push({ repo: name, kind: 'category', time: now, hash: categoryHash(category), payload: category });
    }
  }
  return data;
}

export function setKind(repos: Repos, name: RepoName, kind: string): void {
  repoFor(repos, name).kind = kind;
}
export type { CategoryState, ItemOf };
