import { matchesAnyGlob, shouldSkipDir } from "./biome-glob.js";
import { normalizeAbs, posix } from "./paths.js";
import type { FsBridge } from "./promise-fs.js";

/** Durable Object storage key for the last workspace `rev` Biome processed. */
export const BIOME_REV_KEY = "mjolnir:biomeRev";

export interface VfsQuery {
  all<Row extends object>(query: string, ...bindings: unknown[]): Row[];
  one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined;
  scalar<T>(query: string, ...bindings: unknown[]): T | undefined;
}

export interface BiomeRevStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
}

export interface ChangedDetectOptions {
  cwd: string;
  globs: readonly string[];
  vfs?: VfsQuery;
  revStore?: BiomeRevStore;
}

export interface ChangedDetectResult {
  changed: string[];
  /** Workspace `rev` captured for this scan. `null` when SQLite is unavailable. */
  nextRev: number | null;
}

/**
 * Record the current workspace `rev` when the store has no cursor and the
 * VFS has no files yet. That is the workspace-setup point: a later clone or
 * write gets a higher `rev` and shows up as changed, without a tree walk.
 * If files already exist and there is no cursor, leave the cursor unset so
 * the first path-less run can fall back to a full matching-file scan.
 */
export interface BiomeRevScope {
  cwd: string;
  globs: readonly string[];
}

export function biomeRevScopeKey(scope: BiomeRevScope): string {
  return `${BIOME_REV_KEY}:${normalizeAbs(scope.cwd)}:${scope.globs.join(",")}`;
}

export async function seedBiomeCursor(vfs: VfsQuery, store: BiomeRevStore): Promise<number | null> {
  const existing = await readBiomeRev(store);
  if (existing != null) return existing;
  if (workspaceHasFiles(vfs)) return null;
  const rev = readCurrentRev(vfs);
  if (rev == null) return null;
  await writeBiomeRev(store, rev);
  return rev;
}

/**
 * Return matching files that changed since the last Biome revision cursor.
 * A missing cursor treats every matching file as changed. Later runs query
 * `vfs_nodes` for `rev` greater than the cursor and resolve those inodes
 * through `vfs_dirents`. `vfs_changes` records deletes and rename sources;
 * those paths are left out of the target list because the file is gone.
 * `node_modules` is never walked.
 */
export async function detectChangedBiomeFiles(
  bridge: FsBridge,
  options: ChangedDetectOptions,
): Promise<ChangedDetectResult> {
  const nextRev = options.vfs ? readCurrentRev(options.vfs) : null;
  const lastRev = options.revStore
    ? await readBiomeRev(options.revStore, { cwd: options.cwd, globs: options.globs })
    : null;
  if (!options.vfs || lastRev == null || nextRev == null) {
    return { changed: await listMatchingFiles(bridge, options.cwd, options.globs), nextRev };
  }
  return {
    changed: changedPathsSince(options.vfs, lastRev, nextRev, options.cwd, options.globs),
    nextRev,
  };
}

export async function writeBiomeRev(store: BiomeRevStore, rev: number, scope?: BiomeRevScope): Promise<void> {
  await store.put(scope ? biomeRevScopeKey(scope) : BIOME_REV_KEY, rev);
}

export async function readBiomeRev(store: BiomeRevStore, scope?: BiomeRevScope): Promise<number | null> {
  if (scope) {
    const scoped = parseRev(await store.get(biomeRevScopeKey(scope)));
    if (scoped != null) return scoped;
  }
  return parseRev(await store.get(BIOME_REV_KEY));
}

function parseRev(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function vfsFromWorkspace(workspace: unknown): VfsQuery | undefined {
  if (!workspace || typeof workspace !== "object") return undefined;
  const direct = asVfsQuery((workspace as { db?: unknown }).db);
  if (direct) return direct;
  const fs = (workspace as { fs?: { db?: unknown } }).fs;
  return asVfsQuery(fs?.db);
}

export function listMatchingFiles(bridge: FsBridge, cwd: string, globs: readonly string[]): Promise<string[]> {
  return walkMatching(bridge, cwd, globs);
}

function workspaceHasFiles(db: VfsQuery): boolean {
  try {
    return db.one<{ present: number }>("SELECT 1 AS present FROM vfs_nodes WHERE type = 'file' LIMIT 1") != null;
  } catch {
    return true;
  }
}

function readCurrentRev(db: VfsQuery): number | null {
  try {
    const rev = db.scalar<number>("SELECT v FROM vfs_meta WHERE k = 'rev'");
    return typeof rev === "number" && Number.isFinite(rev) ? rev : null;
  } catch {
    return null;
  }
}

function changedPathsSince(
  db: VfsQuery,
  lastRev: number,
  nextRev: number,
  cwd: string,
  globs: readonly string[],
): string[] {
  const root = normalizeAbs(cwd);
  const found = new Set<string>();
  let rows: Array<{ inode: number; type: string }> = [];
  try {
    rows = db.all<{ inode: number; type: string }>(
      "SELECT inode, type FROM vfs_nodes WHERE rev > ? AND rev <= ? ORDER BY rev",
      lastRev,
      nextRev,
    );
  } catch {
    return [];
  }
  for (const row of rows) {
    if (row.type !== "file") continue;
    for (const path of pathsForInode(db, row.inode)) {
      if (isBiomeTarget(path, root, globs)) found.add(path);
    }
  }
  // Deletes and rename sources live in vfs_changes. Drop any path that no
  // longer exists so a stale dirent cannot keep a removed file in the set.
  try {
    const deleted = db.all<{ path: string; rev: number }>(
      "SELECT path, rev FROM vfs_changes WHERE rev > ? AND rev <= ? AND op = 'delete'",
      lastRev,
      nextRev,
    );
    for (const row of deleted) {
      const path = normalizeAbs(row.path);
      // A delete followed by a recreate at the same path leaves a live inode
      // whose rev is newer than the delete. Keep that path in the changed set.
      if (liveFileRev(db, path) == null) found.delete(path);
    }
  } catch {
    // Older stores may not have vfs_changes yet. Live inode paths still stand.
  }
  return [...found].sort();
}

function liveFileRev(db: VfsQuery, path: string): number | null {
  const parts = path.split("/").filter(Boolean);
  let inode = 1;
  try {
    for (const part of parts) {
      const row = db.one<{ child_inode: number }>(
        "SELECT child_inode FROM vfs_dirents WHERE parent_inode = ? AND name = ?",
        inode,
        part,
      );
      if (!row) return null;
      inode = row.child_inode;
    }
    const node = db.one<{ type: string; rev: number }>("SELECT type, rev FROM vfs_nodes WHERE inode = ?", inode);
    if (!node || node.type !== "file") return null;
    return node.rev;
  } catch {
    return null;
  }
}

function pathsForInode(db: VfsQuery, inode: number): string[] {
  if (inode === 1) return ["/"];
  const out: string[] = [];
  const walk = (current: number, suffix: string[], depth: number): void => {
    if (depth > 1000) return;
    let rows: Array<{ parent_inode: number; name: string }> = [];
    try {
      rows = db.all<{ parent_inode: number; name: string }>(
        "SELECT parent_inode, name FROM vfs_dirents WHERE child_inode = ?",
        current,
      );
    } catch {
      return;
    }
    for (const row of rows) {
      const next = [row.name, ...suffix];
      if (row.parent_inode === 1) out.push(`/${next.join("/")}`);
      else walk(row.parent_inode, next, depth + 1);
    }
  };
  walk(inode, [], 0);
  return out;
}

function isBiomeTarget(path: string, cwd: string, globs: readonly string[]): boolean {
  const normalized = normalizeAbs(path);
  if (normalized !== cwd && !normalized.startsWith(`${cwd}/`)) return false;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((part) => shouldSkipDir(part))) return false;
  const rel = normalized === cwd ? "." : normalized.slice(cwd.length + 1);
  return matchesAnyGlob(rel, globs) || matchesAnyGlob(relativeToWorkspace(normalized), globs);
}

async function walkMatching(bridge: FsBridge, cwd: string, globs: readonly string[]): Promise<string[]> {
  const root = normalizeAbs(cwd);
  const found: string[] = [];
  await walk(bridge, root, root, globs, found);
  return found.sort();
}

async function walk(
  bridge: FsBridge,
  root: string,
  dir: string,
  globs: readonly string[],
  found: string[],
): Promise<void> {
  const listed = await bridge.call("readdir", { path: dir });
  if (listed.error) return;
  for (const entry of listed.entries ?? []) {
    if (shouldSkipDir(entry.name)) continue;
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") {
      await walk(bridge, root, child, globs, found);
      continue;
    }
    if (entry.kind !== "file") continue;
    const rel = relativeFrom(root, child);
    if (matchesAnyGlob(rel, globs) || matchesAnyGlob(relativeToWorkspace(child), globs)) found.push(child);
  }
}

function relativeFrom(root: string, path: string): string {
  if (path === root) return ".";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function relativeToWorkspace(path: string): string {
  return path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path.replace(/^\/+/, "");
}

function asVfsQuery(value: unknown): VfsQuery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const db = value as VfsQuery;
  if (typeof db.all === "function" && typeof db.one === "function" && typeof db.scalar === "function") return db;
  return undefined;
}
