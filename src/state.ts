import {
  CategoryState,
  Item,
  ItemDelete,
  ItemOf,
  ItemState,
  RepoName,
  RepoManifest,
  RepoState,
  SyncManifest,
  SyncRequest,
  categoryDeleteItemOf,
  categoryItemOf,
  entryKey,
  isCategoryDeleteItem,
  isCategoryItem,
  isDeleteItem,
  isItemState,
  itemOf,
  rootManifest,
  isEmptyRepo,
  strCompare,
} from './models.js';

export type Repos = Map<RepoName, RepoState>;

export function createRepos(): Repos {
  return new Map();
}

export function repoFor(repos: Repos, name: RepoName): RepoState {
  let repo = repos.get(name);
  if (!repo) {
    repo = new RepoState(name);
    repos.set(name, repo);
  }
  return repo;
}

export function manifestOf(repos: Repos): SyncManifest {
  const manifests: Record<RepoName, RepoManifest> = {};
  for (const [name, repo] of repos) {
    const manifest = repo.manifest();
    if (!isEmptyRepo(manifest)) manifests[name] = manifest;
  }
  return rootManifest(manifests);
}

export function applyItems(repos: Repos, items: Item[]): Item[] {
  const changed: Item[] = [];
  const now = Date.now();
  const grouped = new Map<RepoName, Item[]>();
  for (const item of items) {
    const bucket = grouped.get(item.repo) ?? [];
    bucket.push(item);
    grouped.set(item.repo, bucket);
  }

  for (const [name, bucket] of grouped) {
    const repo = repoFor(repos, name);

    for (const item of bucket) {
      if (!isDeleteItem(item)) continue;
      repo.addDelete(item);
      changed.push(item);
    }
    for (const item of bucket) {
      if (!isCategoryDeleteItem(item)) continue;
      repo.addCategoryDelete(item);
      changed.push(item);
    }

    const updates = bucket.filter((item): item is ItemState => isItemState(item.payload));
    if (updates.length > 0) {
      repo.kind = updates[0].kind;
      const touched = repo.applyItems(updates);
      for (const merged of touched.values()) {
        for (const state of merged) changed.push(itemOf(name, state.kind, now, state.payload));
      }
    }

    const categories = bucket
      .filter((item): item is ItemOf<CategoryState> => isCategoryItem(item))
      .map((item) => item.payload);
    if (categories.length > 0) {
      for (const category of repo.applyCategories(categories)) {
        changed.push(categoryItemOf(name, now, category));
      }
    }
  }

  return changed;
}

export function allItems(repos: Repos): Item[] {
  const items: Item[] = [];
  const now = Date.now();
  for (const [name, repo] of repos) {
    for (const entry of repo.entries.values()) {
      for (const item of repo.entryItems(entryKey(entry.ref).toString())) {
        items.push(itemOf(name, item.kind, now, item.payload));
      }
    }
    for (const category of repo.allCategories()) {
      items.push(categoryItemOf(name, now, category));
    }
    for (const deleteItem of repo.deletesFor()) {
      items.push(deleteItem);
    }
    for (const categoryDelete of repo.categoryDeletesFor()) {
      items.push(categoryDelete);
    }
  }
  return items;
}

export function fullRequest(repos: Repos): SyncRequest {
  return { root: manifestOf(repos).root, data: allItems(repos), cursor: 0, ended: true };
}

export function requestFor(repos: Repos, _request: SyncRequest): SyncRequest {
  return fullRequest(repos);
}

export function dataFor(
  repos: Repos,
  name: RepoName,
  entryKeyValue: string,
  cursor: number,
  limit: number,
): SyncRequest {
  const root = manifestOf(repos).root;
  const repo = repos.get(name);
  if (!repo) return { root, data: [], cursor: 0, ended: true };
  const now = Date.now();
  const items: Item[] = [];
  const deleteItem = repo.deletes.get(entryKeyValue);
  if (deleteItem) items.push(deleteItem);
  for (const item of repo.entryItems(entryKeyValue)) {
    items.push(itemOf(name, item.kind, now, item.payload));
  }
  return page(root, items, cursor, limit);
}

export function categoryData(repos: Repos, name: RepoName, cursor: number, limit: number): SyncRequest {
  const root = manifestOf(repos).root;
  const repo = repos.get(name);
  if (!repo) return { root, data: [], cursor: 0, ended: true };
  const now = Date.now();
  const items: Item[] = [];
  for (const category of repo.allCategories()) items.push(categoryItemOf(name, now, category));
  for (const categoryDelete of repo.categoryDeletesFor()) items.push(categoryDelete);
  return page(root, items, cursor, limit);
}

export function page(root: bigint, items: Item[], cursor: number, limit: number): SyncRequest {
  const size = Math.min(Math.max(limit, 1), MAX_PAGE_ITEMS);
  const from = Math.min(Math.max(cursor, 0), items.length);
  const to = Math.min(from + size, items.length);
  return { root, data: items.slice(from, to), cursor: to, ended: to >= items.length };
}

export function itemsOfEntry(repos: Repos, name: RepoName, keys: Set<string>): Item[] {
  const repo = repos.get(name);
  if (!repo) return [];
  const now = Date.now();
  const items: Item[] = [];
  for (const key of [...keys].sort(strCompare)) {
    const deleteItem: ItemDelete | undefined = repo.deletes.get(key);
    if (deleteItem) items.push(deleteItem);
    for (const item of repo.entryItems(key)) items.push(itemOf(name, item.kind, now, item.payload));
  }
  return items;
}

export const MAX_PAGE_ITEMS = 200;
