import type { MountEntry, MountManifest, MountRoot } from "./manifest.js";
import { normalizeAbs, posix, relativeTo } from "./paths.js";
import { readMeta, readPackageFile, type PackageBucket, type PackageMeta } from "./r2.js";

export interface MountHit {
  /** Absolute path of the file or directory. */
  path: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  /** Package bytes are read-only. A `file:` link target is not. */
  readonly: boolean;
  integrity?: string;
  /** Path inside the cached package. Empty for the package directory itself. */
  inner?: string;
  target?: string;
  /** For `file:` links, the absolute workspace path this name points at. */
  linkPath?: string;
}

function binDirectory(entryPath: string): string {
  return posix.join(posix.dirname(entryPath), ".bin");
}

function rootFor(manifest: MountManifest, absolute: string): { root: MountRoot; rel: string } | null {
  let best: { root: MountRoot; rel: string } | null = null;
  for (const root of manifest.roots) {
    const rel = relativeTo(root.dir, absolute);
    if (rel === null) continue;
    if (!best || root.dir.length > best.root.dir.length) best = { root, rel };
  }
  return best;
}

function longestEntry(entries: readonly MountEntry[], rel: string): MountEntry | null {
  let best: MountEntry | null = null;
  for (const entry of entries) {
    if (rel !== entry.path && !rel.startsWith(`${entry.path}/`)) continue;
    if (!best || entry.path.length > best.path.length) best = entry;
  }
  return best;
}

/**
 * Resolve one absolute workspace path against the install manifest.
 * Returns null when the path is not part of the package mount.
 */
export function resolveMount(manifest: MountManifest, absolute: string): MountHit | null {
  const full = normalizeAbs(absolute);
  const located = rootFor(manifest, full);
  if (!located) return null;
  const { root, rel } = located;
  if (!rel) return null;

  for (const entry of root.entries) {
    if (!entry.bins) continue;
    const binDir = binDirectory(entry.path);
    for (const [name, binPath] of Object.entries(entry.bins)) {
      if (rel !== posix.join(binDir, name)) continue;
      const target = posix.join(root.dir, entry.path, binPath);
      return {
        path: full,
        kind: "symlink",
        mode: 0o777,
        size: target.length,
        readonly: true,
        target,
        integrity: entry.integrity,
      };
    }
  }

  if (rel === "node_modules" || rel.endsWith("/node_modules") || rel.endsWith("/.bin")) {
    return { path: full, kind: "dir", mode: 0o755, size: 0, readonly: true };
  }

  const entry = longestEntry(root.entries, rel);
  if (!entry) {
    // A directory that only exists because packages live under it (`@scope`, `node_modules`).
    if (root.entries.some((item) => item.path.startsWith(`${rel}/`) || binDirectory(item.path).startsWith(`${rel}/`) || binDirectory(item.path) === rel)) {
      return { path: full, kind: "dir", mode: 0o755, size: 0, readonly: true };
    }
    return null;
  }

  if (entry.link) {
    const linked = normalizeAbs(posix.join(root.dir, entry.link));
    const inner = rel === entry.path ? "" : rel.slice(entry.path.length + 1);
    const linkPath = inner ? posix.join(linked, inner) : linked;
    return {
      path: full,
      kind: "symlink",
      mode: 0o777,
      size: linkPath.length,
      readonly: false,
      target: linkPath,
      linkPath,
    };
  }

  const inner = rel === entry.path ? "" : rel.slice(entry.path.length + 1);
  const packageInner = entry.subpath ? (inner ? posix.join(entry.subpath, inner) : entry.subpath) : inner;
  return {
    path: full,
    kind: inner ? "file" : "dir",
    mode: inner ? 0o644 : 0o755,
    size: 0,
    readonly: true,
    integrity: entry.integrity,
    inner: packageInner,
  };
}

export function listMountChildren(manifest: MountManifest, directory: string): string[] {
  const full = normalizeAbs(directory);
  const names = new Set<string>();
  const located = rootFor(manifest, full);
  if (!located) return [];
  const { root, rel } = located;
  const prefix = rel ? `${rel}/` : "";
  const consider = (childPath: string) => {
    if (prefix && !childPath.startsWith(prefix)) return;
    if (!prefix && !childPath) return;
    const rest = prefix ? childPath.slice(prefix.length) : childPath;
    const name = rest.split("/")[0];
    if (name) names.add(name);
  };
  for (const entry of root.entries) {
    consider(entry.path);
    if (!entry.bins) continue;
    const binDir = binDirectory(entry.path);
    consider(binDir);
    for (const name of Object.keys(entry.bins)) consider(posix.join(binDir, name));
  }
  return [...names].sort();
}

export interface MountDirent {
  name: string;
  kind: "file" | "dir" | "symlink";
}

/**
 * Children of one mount directory, including files inside an R2 package.
 * The install manifest only names package roots; `meta.json` names the
 * files and nested directories those packages contain.
 */
export async function listMountDirectory(
  bucket: PackageBucket,
  manifest: MountManifest,
  directory: string,
): Promise<MountDirent[]> {
  const full = normalizeAbs(directory);
  const names = new Map<string, MountDirent["kind"]>();
  for (const name of listMountChildren(manifest, full)) {
    const child = resolveMount(manifest, posix.join(full, name));
    if (!child) {
      names.set(name, "dir");
      continue;
    }
    if (child.linkPath || child.kind === "symlink") {
      names.set(name, "symlink");
      continue;
    }
    const stated = await statMount(bucket, child);
    names.set(name, stated.kind === "symlink" ? "symlink" : stated.kind === "dir" ? "dir" : "file");
  }

  const hit = resolveMount(manifest, full);
  if (hit?.integrity && !hit.linkPath) {
    const stated = await statMount(bucket, hit);
    if (stated.kind === "dir") {
      const meta = await readMeta(bucket, hit.integrity);
      const inner = hit.inner ?? "";
      const prefix = inner ? `${inner}/` : "";
      for (const entry of meta?.entries ?? []) {
        if (inner && entry.path !== inner && !entry.path.startsWith(prefix)) continue;
        const rest = !inner ? entry.path : entry.path === inner ? "" : entry.path.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf("/");
        const name = slash < 0 ? rest : rest.slice(0, slash);
        if (!name) continue;
        if (slash >= 0) {
          if (!names.has(name)) names.set(name, "dir");
        } else {
          names.set(name, entry.kind);
        }
      }
    }
  }

  return [...names.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, kind]) => ({ name, kind }));
}

/** Fill in kind, mode, size, and symlink target from the cached package metadata. */
export async function statMount(bucket: PackageBucket, hit: MountHit): Promise<MountHit> {
  if (!hit.integrity || hit.linkPath || hit.kind === "symlink") return hit;
  const meta = await readMeta(bucket, hit.integrity);
  if (!meta) return hit;
  if (!hit.inner) return { ...hit, kind: "dir", mode: 0o755 };
  return applyMeta(hit, meta);
}

function applyMeta(hit: MountHit, meta: PackageMeta): MountHit {
  const inner = hit.inner ?? "";
  const exact = meta.entries.find((entry) => entry.path === inner);
  if (exact) {
    return {
      ...hit,
      kind: exact.kind,
      mode: exact.mode,
      size: exact.size,
      target: exact.target,
    };
  }
  if (meta.entries.some((entry) => entry.path.startsWith(`${inner}/`))) {
    return { ...hit, kind: "dir", mode: 0o755, size: 0 };
  }
  return hit;
}

export async function readMountFile(bucket: PackageBucket, hit: MountHit): Promise<Uint8Array | null> {
  if (!hit.integrity || !hit.inner) return null;
  const meta = await readMeta(bucket, hit.integrity);
  if (!meta) return null;
  const entry = meta.entries.find((item) => item.path === hit.inner);
  if (!entry) return null;
  if (entry.kind === "symlink" && entry.target) {
    const next = entry.target.startsWith("/")
      ? entry.target
      : posix.normalize(posix.join(posix.dirname(hit.inner), entry.target));
    return readPackageFile(bucket, hit.integrity, next);
  }
  if (entry.kind !== "file") return null;
  return readPackageFile(bucket, hit.integrity, hit.inner);
}

export function mountEntriesFromPlan(
  packages: ReadonlyArray<{
    path: string;
    integrity?: string;
    link?: string;
    bins?: Record<string, string>;
    name?: string;
    version?: string;
    inBundle?: boolean;
    subpath?: string;
  }>,
): MountEntry[] {
  return packages
    .filter((pkg) => pkg.path.startsWith("node_modules/") || pkg.path.includes("/node_modules/"))
    .map((pkg) => ({
      path: pkg.path,
      integrity: pkg.link ? undefined : pkg.integrity,
      subpath: pkg.subpath,
      link: pkg.link,
      bins: pkg.bins,
      name: pkg.name,
      version: pkg.version,
    }));
}
