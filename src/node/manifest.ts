import { MANIFEST_FILENAME, MANIFEST_STORAGE_KEY, WORKSPACE_ROOT } from "./limits.js";
import { joinAbs, normalizeAbs } from "./paths.js";

export interface MountEntry {
  /** Relative to the project root, for example `node_modules/left-pad`. */
  path: string;
  integrity?: string;
  /** Path inside that package when the entry is bundled into a parent tarball. */
  subpath?: string;
  /** `file:` / workspace target, relative to the project root. Not read-only. */
  link?: string;
  bins?: Record<string, string>;
  name?: string;
  version?: string;
}

export interface MountRoot {
  /** Absolute project directory, usually `/workspace`. */
  dir: string;
  entries: MountEntry[];
}

export interface MountManifest {
  version: 1;
  roots: MountRoot[];
}

export interface ManifestHolder {
  version: string;
  manifest: MountManifest | null;
  loaded: boolean;
}

export function emptyManifest(): MountManifest {
  return { version: 1, roots: [] };
}

export function createManifestHolder(): ManifestHolder {
  return { version: "0", manifest: null, loaded: false };
}

export function isMountManifest(value: unknown): value is MountManifest {
  if (!value || typeof value !== "object") return false;
  const record = value as MountManifest;
  return record.version === 1 && Array.isArray(record.roots);
}

export interface ManifestStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
}

export async function loadManifest(holder: ManifestHolder, storage: ManifestStorage): Promise<MountManifest> {
  if (holder.loaded && holder.manifest) return holder.manifest;
  const saved = await storage.get(MANIFEST_STORAGE_KEY);
  holder.manifest = isMountManifest(saved) ? saved : emptyManifest();
  holder.loaded = true;
  return holder.manifest;
}

export async function saveManifest(
  holder: ManifestHolder,
  storage: ManifestStorage,
  manifest: MountManifest,
): Promise<void> {
  holder.manifest = manifest;
  holder.loaded = true;
  holder.version = `${Date.now()}-${manifest.roots.reduce((sum, root) => sum + root.entries.length, 0)}`;
  await storage.put(MANIFEST_STORAGE_KEY, manifest);
}

/** Replace the root for `dir` and keep every other project. */
export function upsertRoot(current: MountManifest, dir: string, entries: MountEntry[]): MountManifest {
  const normalized = normalizeAbs(dir);
  const roots = current.roots.filter((root) => normalizeAbs(root.dir) !== normalized);
  roots.push({ dir: normalized, entries });
  return { version: 1, roots };
}

export function manifestFilePath(dir: string): string {
  return joinAbs(dir || WORKSPACE_ROOT, MANIFEST_FILENAME);
}
