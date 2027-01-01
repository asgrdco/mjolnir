import type { HostFs } from "./host-fs.js";
import { FS_MESSAGE_BYTES } from "./limits.js";
import type { MountManifest } from "./manifest.js";
import { listMountDirectory, readMountFile, resolveMount, statMount } from "./mount.js";
import { normalizeAbs, posix } from "./paths.js";
import type { PackageBucket } from "./r2.js";

export interface LiveResponse {
  error?: string;
  message?: string;
  dataBase64?: string;
  bytesRead?: number;
  size?: number;
  text?: string;
  stat?: { kind: "file" | "dir" | "symlink"; mode: number; size: number; mtimeMs: number };
  entries?: Array<{ name: string; kind: "file" | "dir" | "symlink" }>;
  target?: string;
  ok?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

export interface LiveFs {
  call(op: string, payload: Record<string, unknown>): Promise<LiveResponse>;
}

const MUTATIONS = new Set([
  "write",
  "append",
  "mkdir",
  "rm",
  "rename",
  "symlink",
  "unlink",
  "chmod",
  "truncate",
  "copy",
]);

/**
 * One live filesystem operation against the workspace and the read-only
 * package mount. Nothing is cached for the guest: the next call sees
 * whatever the workspace has at that moment.
 */
export function createLiveFs(options: {
  fs: HostFs;
  bucket: PackageBucket;
  manifest: MountManifest;
  shell?: (command: string, env?: Record<string, string>) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** Test hook. Runs after a successful read, so the next read can observe an outside write. */
  afterRead?: (path: string) => Promise<void> | void;
}): LiveFs {
  /** Last ranged read. Sequential 1 MiB ranges of one large file reuse these bytes. */
  let rangeCache: { path: string; data: Uint8Array; size: number; mtimeMs: number } | null = null;
  return {
    async call(op, payload) {
      try {
        if (op === "shell") {
          if (!options.shell) return err("ENOSYS", "child_process has no shell bridge");
          const result = await options.shell(String(payload.command ?? ""), payload.env as Record<string, string> | undefined);
          return { ok: true, ...result };
        }
        const path = typeof payload.path === "string" ? normalizeAbs(payload.path) : "";
        if (MUTATIONS.has(op) && path && (await readonly(options, path, op))) {
          return err("EROFS", "read-only file system");
        }
        if (MUTATIONS.has(op) || op === "rename") rangeCache = null;
        if (op === "rename" && typeof payload.to === "string" && (await readonly(options, normalizeAbs(payload.to), op))) {
          return err("EROFS", "read-only file system");
        }
        switch (op) {
          case "read":
            return await read(options, path, payload, rangeCache, (next) => {
              rangeCache = next;
            });
          case "stat":
            return { stat: await statPath(options, path, payload.follow !== false) };
          case "lstat":
            return { stat: await statPath(options, path, false) };
          case "readdir":
            return { entries: await list(options, path) };
          case "readlink":
            return { target: await linkTarget(options, path) };
          case "realpath":
            return { text: await real(options, path) };
          case "access":
            await statPath(options, path, true);
            if ((Number(payload.mode) & 2) !== 0 && (await readonly(options, path, "access"))) {
              return err("EROFS", "read-only file system");
            }
            return { ok: true };
          case "write":
            await write(options, path, decode(String(payload.dataBase64 ?? "")), false);
            return { ok: true };
          case "append": {
            const prev = await readBytes(options, path).catch(() => new Uint8Array());
            const next = decode(String(payload.dataBase64 ?? ""));
            const merged = new Uint8Array(prev.length + next.length);
            merged.set(prev);
            merged.set(next, prev.length);
            await write(options, path, merged, false);
            return { ok: true };
          }
          case "mkdir":
            await options.fs.mkdir(path, { recursive: payload.recursive === true });
            return { ok: true };
          case "rm":
            await options.fs.rm(path, { recursive: payload.recursive === true, force: payload.force === true });
            return { ok: true };
          case "unlink":
            await options.fs.rm(path, { force: false });
            return { ok: true };
          case "rename":
            await options.fs.mv(path, normalizeAbs(String(payload.to)));
            return { ok: true };
          case "symlink":
            if (!options.fs.symlink) return err("ENOSYS", "symlink");
            await options.fs.symlink(String(payload.target ?? ""), path);
            return { ok: true };
          case "chmod":
            if (!options.fs.chmod) return err("ENOSYS", "chmod");
            await options.fs.chmod(path, Number(payload.mode) & 0o777);
            return { ok: true };
          case "copy": {
            const data = await readBytes(options, path);
            await write(options, normalizeAbs(String(payload.to)), data, false);
            return { ok: true };
          }
          default:
            return err("ENOSYS", op);
        }
      } catch (error) {
        return err(codeOf(error), error instanceof Error ? error.message : String(error));
      }
    },
  };
}

async function readonly(
  options: { manifest: MountManifest },
  path: string,
  op: string,
): Promise<boolean> {
  const hit = resolveMount(options.manifest, path);
  if (!hit) return false;
  if (hit.linkPath && op !== "unlink" && op !== "rename") return false;
  return hit.readonly;
}

async function read(
  options: Parameters<typeof createLiveFs>[0],
  path: string,
  payload: Record<string, unknown>,
  rangeCache: { path: string; data: Uint8Array; size: number; mtimeMs: number } | null,
  setRangeCache: (next: { path: string; data: Uint8Array; size: number; mtimeMs: number } | null) => void,
): Promise<LiveResponse> {
  const ranged = payload.offset != null || payload.length != null;
  const stated = ranged ? await statPath(options, path, true) : null;
  const reusable =
    ranged &&
    rangeCache?.path === path &&
    stated?.kind === "file" &&
    rangeCache.size === stated.size &&
    rangeCache.mtimeMs === stated.mtimeMs;
  const data = reusable ? rangeCache!.data : await readBytes(options, path);
  if (ranged) {
    const stamp = stated ?? (await statPath(options, path, true));
    setRangeCache({ path, data, size: stamp.size, mtimeMs: stamp.mtimeMs });
  } else setRangeCache(null);
  if (!ranged && data.byteLength > FS_MESSAGE_BYTES) {
    return err("ERR_FS_FILE_TOO_LARGE", `${path} is ${data.byteLength} bytes; open it and read a range`);
  }
  const offset = Math.max(0, Number(payload.offset ?? 0));
  const length = payload.length == null ? data.byteLength - offset : Math.max(0, Number(payload.length));
  const slice = data.subarray(offset, offset + length);
  if (options.afterRead) {
    setRangeCache(null);
    await options.afterRead(path);
  }
  return { dataBase64: Buffer.from(slice).toString("base64"), bytesRead: slice.byteLength, size: data.byteLength };
}

async function readBytes(options: Parameters<typeof createLiveFs>[0], path: string): Promise<Uint8Array> {
  const hit = resolveMount(options.manifest, path);
  if (hit?.integrity && !hit.linkPath) {
    const target = hit.kind === "symlink" && hit.target ? resolveMount(options.manifest, hit.target) : hit;
    const bytes = target ? await readMountFile(options.bucket, target.inner ? target : { ...target, inner: hit.inner }) : null;
    const data = bytes ?? (hit.inner ? await readMountFile(options.bucket, hit) : null);
    if (!data) throw errno("ENOENT", path);
    return data;
  }
  const file = hit?.linkPath ?? path;
  if (!(await options.fs.exists(file))) throw errno("ENOENT", path);
  const stat = await options.fs.stat(file);
  if (stat.isDirectory) throw errno("EISDIR", path);
  return options.fs.readFileBuffer(file);
}

async function write(options: Parameters<typeof createLiveFs>[0], path: string, data: Uint8Array, append: boolean): Promise<void> {
  if (await readonly(options, path, "write")) throw errno("EROFS", path);
  const parent = posix.dirname(path);
  if (!(await options.fs.exists(parent))) throw errno("ENOENT", path);
  if (append && (await options.fs.exists(path))) {
    const prev = await options.fs.readFileBuffer(path);
    const merged = new Uint8Array(prev.length + data.length);
    merged.set(prev);
    merged.set(data, prev.length);
    await options.fs.writeFile(path, merged);
    return;
  }
  await options.fs.writeFile(path, data);
}

async function statPath(
  options: Parameters<typeof createLiveFs>[0],
  path: string,
  follow: boolean,
): Promise<NonNullable<LiveResponse["stat"]>> {
  const hit = resolveMount(options.manifest, path);
  if (hit && !hit.linkPath) {
    if (hit.kind === "symlink" && !follow) {
      return { kind: "symlink", mode: 0o777, size: (hit.target ?? "").length, mtimeMs: 0 };
    }
    const stated = await statMount(options.bucket, hit.kind === "symlink" && hit.target ? (resolveMount(options.manifest, hit.target) ?? hit) : hit);
    return {
      kind: stated.kind === "symlink" ? "symlink" : stated.kind === "dir" ? "dir" : "file",
      mode: stated.mode & 0o777,
      size: stated.size,
      mtimeMs: 0,
    };
  }
  const file = follow ? (hit?.linkPath ?? path) : path;
  if (!(await options.fs.exists(file))) throw errno("ENOENT", path);
  const stat = follow ? await options.fs.stat(file) : await options.fs.lstat(file);
  return {
    kind: stat.isSymbolicLink ? "symlink" : stat.isDirectory ? "dir" : "file",
    mode: stat.mode & 0o777,
    size: stat.size,
    mtimeMs: stat.mtime.getTime(),
  };
}

async function list(options: Parameters<typeof createLiveFs>[0], path: string): Promise<NonNullable<LiveResponse["entries"]>> {
  const names = new Map<string, "file" | "dir" | "symlink">();
  if (await options.fs.exists(path)) {
    const stat = await options.fs.stat(path);
    if (!stat.isDirectory) throw errno("ENOTDIR", path);
    for (const name of await options.fs.readdir(path)) {
      const child = posix.join(path, name);
      const st = await options.fs.lstat(child);
      names.set(name, st.isSymbolicLink ? "symlink" : st.isDirectory ? "dir" : "file");
    }
  }
  for (const entry of await listMountDirectory(options.bucket, options.manifest, path)) {
    names.set(entry.name, entry.kind);
  }
  if (!names.size && !(await options.fs.exists(path)) && !resolveMount(options.manifest, path)) {
    throw errno("ENOENT", path);
  }
  return [...names.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, kind]) => ({ name, kind }));
}

async function linkTarget(options: Parameters<typeof createLiveFs>[0], path: string): Promise<string> {
  const hit = resolveMount(options.manifest, path);
  if (hit?.kind === "symlink" && hit.target) return hit.target;
  if (!options.fs.readlink || !(await options.fs.exists(path))) throw errno("ENOENT", path);
  return options.fs.readlink(path);
}

async function real(options: Parameters<typeof createLiveFs>[0], path: string): Promise<string> {
  let current = normalizeAbs(path);
  for (let i = 0; i < 16; i += 1) {
    const hit = resolveMount(options.manifest, current);
    if (hit?.kind === "symlink" && hit.target) {
      current = hit.target.startsWith("/") ? normalizeAbs(hit.target) : normalizeAbs(posix.join(posix.dirname(current), hit.target));
      continue;
    }
    if (hit) return current;
    if (!(await options.fs.exists(current))) throw errno("ENOENT", path);
    const stat = await options.fs.lstat(current);
    if (!stat.isSymbolicLink || !options.fs.readlink) return current;
    const target = await options.fs.readlink(current);
    current = target.startsWith("/") ? normalizeAbs(target) : normalizeAbs(posix.join(posix.dirname(current), target));
  }
  throw errno("ELOOP", path);
}

function decode(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function errno(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function codeOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  const message = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z]{2,12})/.exec(message);
  return match?.[1] ?? "EIO";
}

function err(code: string, message: string): LiveResponse {
  return { error: code, message };
}
