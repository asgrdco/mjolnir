import type { FileReader } from "./bundle.js";
import type { HostFs } from "./host-fs.js";
import type { MountManifest } from "./manifest.js";
import { readMountFile, resolveMount, statMount } from "./mount.js";
import type { PackageBucket } from "./r2.js";

/** Read the workspace and the read-only package mount. Nothing is cached for the guest. */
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
