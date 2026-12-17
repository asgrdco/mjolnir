import type { FileReader } from "./bundle.js";
import type { HostFs } from "./host-fs.js";
import { SNAPSHOT_BYTE_BUDGET } from "./limits.js";
import type { MountManifest } from "./manifest.js";
import { encodeBase64, type SnapshotNode } from "./memory-fs.js";
import { readMountFile, resolveMount, statMount } from "./mount.js";
import { normalizeAbs, posix } from "./paths.js";
import { readMeta, readPackageFile, type PackageBucket } from "./r2.js";

export interface Snapshot {
  nodes: SnapshotNode[];
  readonlyPrefixes: string[];
  /** Paths the byte budget left out. Async `fs` reads them through the bridge. */
  omitted: string[];
}

export function createReader(fs: HostFs, bucket: PackageBucket, manifest: MountManifest): FileReader {
  return {
    async stat(path: string) {
      const hit = resolveMount(manifest, path);
      if (hit && !hit.linkPath) {
        const stated = await statMount(bucket, hit);
        return { kind: stated.kind, target: stated.target };
      }
      const target = hit?.linkPath ?? path;
      if (!(await fs.exists(target))) return null;
      const stat = await fs.lstat(target);
      return {
        kind: stat.isSymbolicLink ? "symlink" : stat.isDirectory ? "dir" : "file",
        target: stat.isSymbolicLink && fs.readlink ? await fs.readlink(target) : undefined,
      };
    },
    async read(path: string) {
      const hit = resolveMount(manifest, path);
      if (hit?.integrity && !hit.linkPath) {
        if (hit.kind === "symlink" && hit.target) {
          const followed = resolveMount(manifest, hit.target);
          if (followed) return readMountFile(bucket, followed);
        }
        return readMountFile(bucket, hit);
      }
      const target = hit?.linkPath ?? path;
      if (!(await fs.exists(target))) return null;
      const stat = await fs.stat(target);
      if (!stat.isFile) return null;
      return fs.readFileBuffer(target);
    },
  };
}

function prefixesOf(manifest: MountManifest): string[] {
  const prefixes = new Set<string>();
  for (const root of manifest.roots) {
    for (const entry of root.entries) {
      if (entry.link) continue;
      prefixes.add(normalizeAbs(posix.join(root.dir, entry.path)));
      prefixes.add(normalizeAbs(posix.join(root.dir, posix.dirname(entry.path), ".bin")));
    }
  }
  return [...prefixes];
}

/**
 * Preload the workspace and the package mount so sync `fs` can answer
 * without a round trip. Writes to a package prefix are rejected later
 * with `EROFS`. Files past the budget stay on the bridge.
 */
export async function buildSnapshot(
  fs: HostFs,
  bucket: PackageBucket,
  manifest: MountManifest,
  cwd: string,
  budget = SNAPSHOT_BYTE_BUDGET,
): Promise<Snapshot> {
  const nodes: SnapshotNode[] = [];
  const omitted: string[] = [];
  let used = 0;

  const add = (node: SnapshotNode, size: number) => {
    if (used + size > budget && node.kind === "file") {
      omitted.push(node.path);
      return;
    }
    used += size;
    nodes.push(node);
  };

  await walkWorkspace(fs, normalizeAbs(cwd), add);
  await walkMount(bucket, manifest, add);
  return { nodes, readonlyPrefixes: prefixesOf(manifest), omitted };
}

async function walkWorkspace(
  fs: HostFs,
  dir: string,
  add: (node: SnapshotNode, size: number) => void,
): Promise<void> {
  if (!(await fs.exists(dir))) return;
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory) {
    if (stat.isFile) {
      const data = await fs.readFileBuffer(dir);
      add({ path: dir, kind: "file", mode: stat.mode, mtimeMs: stat.mtime.getTime(), dataBase64: encodeBase64(data) }, data.byteLength);
    }
    return;
  }
  add({ path: dir, kind: "dir", mode: stat.mode || 0o755, mtimeMs: stat.mtime.getTime() }, 0);
  let names: string[] = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules") continue;
    await walkWorkspace(fs, posix.join(dir, name), add);
  }
}

async function walkMount(
  bucket: PackageBucket,
  manifest: MountManifest,
  add: (node: SnapshotNode, size: number) => void,
): Promise<void> {
  for (const root of manifest.roots) {
    if (!root.entries.length) continue;
    add({ path: posix.join(root.dir, "node_modules"), kind: "dir", mode: 0o755 }, 0);
    for (const entry of root.entries) {
      const packageRoot = posix.join(root.dir, entry.path);
      if (entry.link) {
        add({ path: packageRoot, kind: "symlink", mode: 0o777, target: posix.join(root.dir, entry.link) }, 0);
        continue;
      }
      if (!entry.integrity) continue;
      await addPackage(bucket, entry.integrity, packageRoot, entry.subpath, add);
      if (!entry.bins) continue;
      const binDir = posix.join(root.dir, posix.dirname(entry.path), ".bin");
      add({ path: binDir, kind: "dir", mode: 0o755 }, 0);
      for (const [name, rel] of Object.entries(entry.bins)) {
        add({
          path: posix.join(binDir, name),
          kind: "symlink",
          mode: 0o777,
          target: posix.join(packageRoot, rel),
        }, 0);
      }
    }
  }
}

async function addPackage(
  bucket: PackageBucket,
  integrity: string,
  packageRoot: string,
  subpath: string | undefined,
  add: (node: SnapshotNode, size: number) => void,
): Promise<void> {
  const meta = await readMeta(bucket, integrity);
  if (!meta) return;
  add({ path: packageRoot, kind: "dir", mode: 0o755 }, 0);
  const prefix = subpath ? `${subpath.replace(/\/$/, "")}/` : "";
  for (const entry of meta.entries) {
    if (prefix && entry.path !== subpath && !entry.path.startsWith(prefix)) continue;
    const rel = prefix && entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.path;
    if (!rel) continue;
    const full = posix.join(packageRoot, rel);
    if (entry.kind === "dir") {
      add({ path: full, kind: "dir", mode: entry.mode || 0o755 }, 0);
      continue;
    }
    if (entry.kind === "symlink") {
      add({ path: full, kind: "symlink", mode: entry.mode || 0o777, target: entry.target ?? "" }, 0);
      continue;
    }
    const data = (await readPackageFile(bucket, integrity, entry.path)) ?? new Uint8Array();
    add({ path: full, kind: "file", mode: entry.mode || 0o644, dataBase64: encodeBase64(data) }, data.byteLength);
  }
}
