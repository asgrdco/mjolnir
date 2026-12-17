import { MOUNT_PATH } from "./limits.js";
import {
  loadManifest,
  type ManifestHolder,
  type ManifestStorage,
  type MountManifest,
} from "./manifest.js";
import { listMountChildren, readMountFile, resolveMount, statMount } from "./mount.js";
import { posix } from "./paths.js";
import type { PackageBucket } from "./r2.js";

/**
 * Read-only passthrough mount `@cloudflare/computer` understands.
 * The workspace serves `/workspace/node_modules` from the R2 cache.
 * Write methods are omitted on purpose: the workspace then rejects
 * mutations with `EROFS` (`read-only mount at ...: cannot modify`).
 *
 * Paths the manifest does not claim return null so a file somebody
 * wrote beside the mount can still live in the workspace. The mount
 * root itself is the read-only tree.
 */
export interface PackagePassthroughMount {
  readonly kind: "mjolnir-packages";
  readonly strategy: "passthrough";
  readonly mode: "read-only";
  version(): Promise<string>;
  stat(path: string): Promise<{ type: "file" | "dir"; size: number; mtime: number; mode: number } | null>;
  readdir(path: string): Promise<Array<{ name: string; type: "file" | "dir"; size: number; mtime: number; mode: number }> | null>;
  readFile(path: string): Promise<{
    stat: { type: "file" | "dir"; size: number; mtime: number; mode: number };
    body: ReadableStream<Uint8Array>;
    offset: number;
  } | null>;
}

function mountRelative(path: string): string {
  const trimmed = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed || trimmed === ".") return "";
  return trimmed;
}

function absoluteOf(rel: string): string {
  return rel ? posix.join(MOUNT_PATH, rel) : MOUNT_PATH;
}

export function createPackageMount(deps: {
  bucket: PackageBucket;
  storage: ManifestStorage;
  holder: ManifestHolder;
  /** Test seam. Production reads the holder, which `setManifest` keeps current. */
  now?: () => number;
}): PackagePassthroughMount {
  const now = deps.now ?? Date.now;
  async function manifest(): Promise<MountManifest> {
    return loadManifest(deps.holder, deps.storage);
  }

  return {
    kind: "mjolnir-packages",
    strategy: "passthrough",
    mode: "read-only",
    async version() {
      await manifest();
      return deps.holder.version;
    },
    async stat(path: string) {
      const rel = mountRelative(path);
      const hit = resolveMount(await manifest(), absoluteOf(rel));
      if (!hit) return rel === "" ? { type: "dir", size: 0, mtime: now(), mode: 0o755 } : null;
      if (hit.linkPath) return null;
      const stated = await statMount(deps.bucket, hit);
      if (stated.kind === "symlink") {
        // The passthrough stat has no symlink type. Present the target bytes as a file
        // when we can, and a directory when the link is the package root.
        return { type: "file", size: stated.size, mtime: now(), mode: 0o644 };
      }
      return {
        type: stated.kind === "dir" ? "dir" : "file",
        size: stated.size,
        mtime: now(),
        mode: stated.mode & 0o777,
      };
    },
    async readdir(path: string) {
      const current = await manifest();
      const rel = mountRelative(path);
      const names = listMountChildren(current, absoluteOf(rel));
      if (!names.length && rel !== "") {
        const hit = resolveMount(current, absoluteOf(rel));
        if (!hit) return null;
      }
      const stamp = now();
      const out = [];
      for (const name of names) {
        const child = resolveMount(current, absoluteOf(rel ? `${rel}/${name}` : name));
        const stated = child ? await statMount(deps.bucket, child) : null;
        const isDir = !stated || stated.kind === "dir" || (stated.kind === "symlink" && stated.linkPath !== undefined && !stated.inner);
        out.push({
          name,
          type: isDir ? ("dir" as const) : ("file" as const),
          size: stated?.size ?? 0,
          mtime: stamp,
          mode: (stated?.mode ?? 0o755) & 0o777,
        });
      }
      return out;
    },
    async readFile(path: string) {
      const current = await manifest();
      const rel = mountRelative(path);
      let hit = resolveMount(current, absoluteOf(rel));
      if (!hit || hit.linkPath) return null;
      if (hit.kind === "symlink" && hit.target) {
        hit = resolveMount(current, hit.target) ?? hit;
      }
      if (!hit.integrity || hit.kind === "dir") return null;
      const data = await readMountFile(deps.bucket, hit);
      if (!data) return null;
      const stat = { type: "file" as const, size: data.byteLength, mtime: now(), mode: (hit.mode & 0o777) || 0o644 };
      return { stat, body: new Blob([data]).stream(), offset: 0 };
    },
  };
}
