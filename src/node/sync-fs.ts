import { Buffer } from "node:buffer";

import { fsError } from "./errors.js";
import { normalizeAbs, posix } from "./paths.js";

export interface SyncStat {
  size: number;
  mode: number;
  mtime: Date;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface SyncDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface TscFileRecord {
  kind: "file";
  dataBase64: string;
  mtimeMs: number;
  mode: number;
  /** Directory listing saw the name, but the bytes are not loaded yet. */
  unloaded?: boolean;
}

export interface TscDirRecord {
  kind: "dir";
  mtimeMs: number;
  mode: number;
}

export interface TscSymlinkRecord {
  kind: "symlink";
  target: string;
  mtimeMs: number;
  mode: number;
}

export type TscNodeRecord = TscFileRecord | TscDirRecord | TscSymlinkRecord;

/** In-memory tree the compiler sees through synchronous `fs`. */
export interface TscSnapshot {
  nodes: Record<string, TscNodeRecord>;
  /** Absolute prefixes that reject writes with `EROFS`. */
  readonlyPrefixes: string[];
}

export interface SyncFsChange {
  path: string;
  kind: "write" | "unlink" | "mkdir" | "utimes";
  dataBase64?: string;
  mtimeMs?: number;
}

export interface SyncFs {
  fs: Record<string, unknown>;
  misses: Set<string>;
  changes: SyncFsChange[];
  snapshot: TscSnapshot;
}

/**
 * Synchronous `fs` backed by a snapshot. TypeScript's `sys` cannot await
 * the workspace bridge, so every read has to hit memory. A miss is recorded
 * so the host can fetch the real path and re-run.
 */
export function createSyncFs(snapshot: TscSnapshot, cwd: () => string): SyncFs {
  const nodes = new Map<string, TscNodeRecord>(Object.entries(snapshot.nodes).map(([path, node]) => [normalizeAbs(path), node]));
  const misses = new Set<string>();
  const changes: SyncFsChange[] = [];
  const fds = new Map<number, { path: string; data: Buffer }>();
  let nextFd = 3;

  function resolve(input: string): string {
    const text = String(input);
    if (text.startsWith("/")) return normalizeAbs(text);
    return normalizeAbs(posix.join(cwd(), text));
  }

  function readonly(path: string): boolean {
    return snapshot.readonlyPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  }

  function ensureParents(path: string): void {
    let current = posix.dirname(path);
    const missing: string[] = [];
    while (current && current !== "/") {
      const node = nodes.get(current);
      if (node?.kind === "dir") break;
      missing.push(current);
      current = posix.dirname(current);
    }
    for (const dir of missing.reverse()) {
      nodes.set(dir, { kind: "dir", mtimeMs: Date.now(), mode: 0o755 });
      changes.push({ path: dir, kind: "mkdir" });
    }
  }

  function follow(path: string, depth = 0): string {
    if (depth > 16) throw fsError("ELOOP", "realpath", path);
    const node = nodes.get(path);
    if (node?.kind !== "symlink") return path;
    const target = node.target.startsWith("/") ? normalizeAbs(node.target) : normalizeAbs(posix.join(posix.dirname(path), node.target));
    return follow(target, depth + 1);
  }

  function lookup(path: string, followLinks: boolean): TscNodeRecord | undefined {
    const full = followLinks ? follow(path) : path;
    return nodes.get(full);
  }

  function miss(path: string): void {
    if (!nodes.has(path)) misses.add(path);
  }

  function statOf(path: string, followLinks: boolean, syscall: string, throwIfNoEntry: boolean): SyncStat | undefined {
    const full = resolve(path);
    const node = lookup(full, followLinks);
    if (!node) {
      miss(full);
      if (!throwIfNoEntry) return undefined;
      throw fsError("ENOENT", syscall, full);
    }
    if (node.kind === "file" && node.unloaded) miss(full);
    const isFile = node.kind === "file";
    const isDirectory = node.kind === "dir";
    const isSymbolicLink = node.kind === "symlink" && !followLinks;
    const size = node.kind === "file" ? decode(node.dataBase64).byteLength : 0;
    return {
      size,
      mode: node.mode,
      mtime: new Date(node.mtimeMs),
      mtimeMs: node.mtimeMs,
      isFile: () => isFile,
      isDirectory: () => isDirectory,
      isSymbolicLink: () => isSymbolicLink,
    };
  }

  function realpathNative(path: string): string {
    const full = resolve(path);
    if (!lookup(full, false) && !nodes.has(full)) {
      miss(full);
      throw fsError("ENOENT", "realpath", full);
    }
    return follow(full);
  }

  const realpathSync = Object.assign((path: string) => realpathNative(path), { native: realpathNative });

  const fs = {
    constants: { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 },
    readFileSync(path: string) {
      const full = follow(resolve(path));
      const node = nodes.get(full);
      if (!node || node.kind !== "file" || node.unloaded) {
        miss(resolve(path));
        throw fsError(node?.kind === "dir" ? "EISDIR" : "ENOENT", "read", full);
      }
      return decode(node.dataBase64);
    },
    writeFileSync(path: string, data: string | Uint8Array) {
      const full = resolve(path);
      if (readonly(full)) throw fsError("EROFS", "write", full);
      ensureParents(full);
      const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
      nodes.set(full, { kind: "file", dataBase64: encode(bytes), mtimeMs: Date.now(), mode: 0o644 });
      changes.push({ path: full, kind: "write", dataBase64: encode(bytes) });
    },
    statSync(path: string, options?: { throwIfNoEntry?: boolean }) {
      return statOf(path, true, "stat", options?.throwIfNoEntry !== false);
    },
    lstatSync(path: string, options?: { throwIfNoEntry?: boolean }) {
      return statOf(path, false, "lstat", options?.throwIfNoEntry !== false);
    },
    readdirSync(path: string, options?: { withFileTypes?: boolean }) {
      const full = follow(resolve(path || "."));
      const dir = nodes.get(full);
      if (!dir) {
        miss(full);
        throw fsError("ENOENT", "readdir", full);
      }
      if (dir.kind !== "dir") throw fsError("ENOTDIR", "readdir", full);
      const prefix = full === "/" ? "/" : `${full}/`;
      const names = new Map<string, TscNodeRecord>();
      for (const [child, node] of nodes) {
        if (child === full || !child.startsWith(prefix)) continue;
        const rest = child.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        names.set(rest, node);
      }
      const entries = [...names.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
      if (!options?.withFileTypes) return entries.map(([name]) => name);
      return entries.map(([name, node]) => ({
        name,
        isFile: () => node.kind === "file",
        isDirectory: () => node.kind === "dir",
        isSymbolicLink: () => node.kind === "symlink",
      }));
    },
    realpathSync,
    mkdirSync(path: string, options?: { recursive?: boolean }) {
      const full = resolve(path);
      if (readonly(full)) throw fsError("EROFS", "mkdir", full);
      if (options?.recursive) {
        const parts = full.split("/").filter(Boolean);
        let current = "";
        for (const part of parts) {
          current += `/${part}`;
          const existing = nodes.get(current);
          if (existing?.kind === "dir") continue;
          if (existing) throw fsError("EEXIST", "mkdir", current);
          if (readonly(current)) throw fsError("EROFS", "mkdir", current);
          nodes.set(current, { kind: "dir", mtimeMs: Date.now(), mode: 0o755 });
          changes.push({ path: current, kind: "mkdir" });
        }
        return;
      }
      const parent = posix.dirname(full);
      if (parent !== full && !lookup(parent, true)) throw fsError("ENOENT", "mkdir", full);
      if (nodes.has(full)) throw fsError("EEXIST", "mkdir", full);
      nodes.set(full, { kind: "dir", mtimeMs: Date.now(), mode: 0o755 });
      changes.push({ path: full, kind: "mkdir" });
    },
    existsSync(path: string) {
      const full = resolve(path);
      const hit = Boolean(lookup(full, true));
      if (!hit) miss(full);
      return hit;
    },
    openSync(path: string, flags: string | number = "r") {
      const full = resolve(path);
      const mode = typeof flags === "string" ? flags : "r";
      if (mode.includes("w")) {
        if (readonly(full)) throw fsError("EROFS", "open", full);
        ensureParents(full);
        const data = Buffer.alloc(0);
        nodes.set(full, { kind: "file", dataBase64: "", mtimeMs: Date.now(), mode: 0o644 });
        const fd = nextFd;
        nextFd += 1;
        fds.set(fd, { path: full, data });
        return fd;
      }
      const node = lookup(full, true);
      if (!node || node.kind !== "file") {
        miss(full);
        throw fsError("ENOENT", "open", full);
      }
      const fd = nextFd;
      nextFd += 1;
      fds.set(fd, { path: full, data: decode(node.dataBase64) });
      return fd;
    },
    writeSync(fd: number, data: string | Uint8Array, _position?: unknown, encoding?: string) {
      const handle = fds.get(fd);
      if (!handle) throw fsError("EBADF", "write");
      const chunk = typeof data === "string" ? Buffer.from(data, (encoding as BufferEncoding) || "utf8") : Buffer.from(data);
      handle.data = Buffer.concat([handle.data, chunk]);
      return chunk.byteLength;
    },
    closeSync(fd: number) {
      const handle = fds.get(fd);
      if (!handle) throw fsError("EBADF", "close");
      fds.delete(fd);
      if (readonly(handle.path)) throw fsError("EROFS", "write", handle.path);
      nodes.set(handle.path, {
        kind: "file",
        dataBase64: encode(handle.data),
        mtimeMs: Date.now(),
        mode: 0o644,
      });
      changes.push({ path: handle.path, kind: "write", dataBase64: encode(handle.data) });
    },
    unlinkSync(path: string) {
      const full = resolve(path);
      if (readonly(full)) throw fsError("EROFS", "unlink", full);
      if (!nodes.has(full)) {
        miss(full);
        throw fsError("ENOENT", "unlink", full);
      }
      nodes.delete(full);
      changes.push({ path: full, kind: "unlink" });
    },
    utimesSync(path: string, _atime: Date | number, mtime: Date | number) {
      const full = resolve(path);
      if (readonly(full)) throw fsError("EROFS", "utimes", full);
      const node = nodes.get(full);
      if (!node) {
        miss(full);
        throw fsError("ENOENT", "utimes", full);
      }
      const mtimeMs = mtime instanceof Date ? mtime.getTime() : Number(mtime) * (Number(mtime) < 1e12 ? 1000 : 1);
      node.mtimeMs = mtimeMs;
      changes.push({ path: full, kind: "utimes", mtimeMs });
    },
    watch() {
      throw fsError("ENOSYS", "watch", undefined, "fs.watch is not available for worker tsc");
    },
    watchFile() {
      throw fsError("ENOSYS", "watchFile", undefined, "fs.watchFile is not available for worker tsc");
    },
    unwatchFile() {},
  };

  return {
    fs,
    misses,
    changes,
    snapshot: {
      readonlyPrefixes: snapshot.readonlyPrefixes,
      get nodes() {
        return Object.fromEntries(nodes);
      },
    },
  };
}

export function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function decode(dataBase64: string): Buffer {
  return Buffer.from(dataBase64, "base64");
}

export function emptySnapshot(readonlyPrefixes: string[] = ["/workspace/node_modules"]): TscSnapshot {
  return {
    readonlyPrefixes,
    nodes: {
      "/": { kind: "dir", mtimeMs: 0, mode: 0o755 },
    },
  };
}

export function putDir(snapshot: TscSnapshot, path: string, mtimeMs = Date.now()): void {
  const full = normalizeAbs(path);
  snapshot.nodes[full] = { kind: "dir", mtimeMs, mode: 0o755 };
  let current = posix.dirname(full);
  while (current && current !== "/" && !snapshot.nodes[current]) {
    snapshot.nodes[current] = { kind: "dir", mtimeMs, mode: 0o755 };
    current = posix.dirname(current);
  }
  if (!snapshot.nodes["/"]) snapshot.nodes["/"] = { kind: "dir", mtimeMs: 0, mode: 0o755 };
}

export function putFile(snapshot: TscSnapshot, path: string, data: Uint8Array, mtimeMs = Date.now(), mode = 0o644): void {
  const full = normalizeAbs(path);
  putDir(snapshot, posix.dirname(full), mtimeMs);
  snapshot.nodes[full] = { kind: "file", dataBase64: encode(data), mtimeMs, mode };
}

export function putSymlink(snapshot: TscSnapshot, path: string, target: string, mtimeMs = Date.now()): void {
  const full = normalizeAbs(path);
  putDir(snapshot, posix.dirname(full), mtimeMs);
  snapshot.nodes[full] = { kind: "symlink", target, mtimeMs, mode: 0o777 };
}
