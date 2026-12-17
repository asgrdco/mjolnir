import { EventEmitter } from "node:events";
import { constants as FS_CONSTANTS } from "node:fs";
import { Readable, Writable } from "node:stream";

import { fsError } from "./errors.js";
import { encodeBase64, MemoryFs, type MemNode, type WatchListener } from "./memory-fs.js";
import { posix } from "./paths.js";

export interface NodeFsBinding {
  fs: NodeFs;
  promises: NodeFsPromises;
}

type FlagSet = {
  read: boolean;
  write: boolean;
  create: boolean;
  trunc: boolean;
  append: boolean;
  excl: boolean;
};

interface OpenFile {
  path: string;
  flags: FlagSet;
  offset: number;
}

type Callback = (error: unknown, ...args: unknown[]) => void;

/**
 * Node's `fs` / `fs/promises` surface over a {@link MemoryFs}.
 * Sync methods only see what was preloaded or written in this process.
 * Async methods can ask `bridge.readFile` for a path the snapshot left out.
 */
export interface FsBridge {
  readFile(path: string): Promise<Uint8Array | null>;
  shell?(
    command: string,
    options: { cwd?: string; env?: Record<string, string> },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export function createNodeFs(mem: MemoryFs, cwd: () => string, bridge?: FsBridge): NodeFsBinding {
  const fds: Array<OpenFile | undefined> = [];

  function resolve(p: PathLike): string {
    const text = pathToString(p);
    if (text.startsWith("/")) return posix.normalize(text);
    return posix.normalize(posix.join(cwd(), text));
  }

  function flagsOf(flags: string | number | undefined): FlagSet {
    if (typeof flags === "number") {
      const write = (flags & FS_CONSTANTS.O_WRONLY) !== 0 || (flags & FS_CONSTANTS.O_RDWR) !== 0;
      return {
        read: (flags & FS_CONSTANTS.O_WRONLY) === 0,
        write,
        create: (flags & FS_CONSTANTS.O_CREAT) !== 0,
        trunc: (flags & FS_CONSTANTS.O_TRUNC) !== 0,
        append: (flags & FS_CONSTANTS.O_APPEND) !== 0,
        excl: (flags & FS_CONSTANTS.O_EXCL) !== 0,
      };
    }
    const text = flags ?? "r";
    const plus = text.includes("+");
    const excl = text.includes("x");
    if (text.startsWith("a")) return { read: plus, write: true, create: true, trunc: false, append: true, excl };
    if (text.startsWith("w")) return { read: plus, write: true, create: true, trunc: true, append: false, excl };
    return { read: true, write: plus, create: false, trunc: false, append: false, excl: false };
  }

  function stats(node: MemNode, bigint = false) {
    const typeBit = node.kind === "dir" ? 0o040000 : node.kind === "symlink" ? 0o120000 : 0o100000;
    const size = node.kind === "file" ? (node.content?.bytes.length ?? 0) : node.kind === "symlink" ? Buffer.byteLength(node.target ?? "") : 4096;
    const num = (value: number) => (bigint ? BigInt(value) : value);
    return {
      dev: num(1),
      ino: num(node.ino),
      mode: num(typeBit | (node.mode & 0o777)),
      nlink: num(1),
      uid: num(node.uid),
      gid: num(node.gid),
      rdev: num(0),
      size: num(size),
      blksize: num(4096),
      blocks: num(Math.ceil(size / 512)),
      atimeMs: bigint ? BigInt(node.mtimeMs) : node.mtimeMs,
      mtimeMs: bigint ? BigInt(node.mtimeMs) : node.mtimeMs,
      ctimeMs: bigint ? BigInt(node.mtimeMs) : node.mtimeMs,
      birthtimeMs: bigint ? BigInt(node.mtimeMs) : node.mtimeMs,
      atime: new Date(node.mtimeMs),
      mtime: new Date(node.mtimeMs),
      ctime: new Date(node.mtimeMs),
      birthtime: new Date(node.mtimeMs),
      isFile: () => node.kind === "file",
      isDirectory: () => node.kind === "dir",
      isSymbolicLink: () => node.kind === "symlink",
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  }

  function dirent(name: string, node: MemNode) {
    return {
      name,
      parentPath: undefined as string | undefined,
      isFile: () => node.kind === "file",
      isDirectory: () => node.kind === "dir",
      isSymbolicLink: () => node.kind === "symlink",
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  }

  async function ensureLoaded(path: string): Promise<void> {
    if (mem.has(path) || !bridge) return;
    const bytes = await bridge.readFile(path);
    if (!bytes) return;
    mem.seed(path, bytes);
  }

  function readFileSync(p: PathLike, options?: Encoding | { encoding?: Encoding | null; flag?: string } | null): string | Buffer {
    const path = resolve(p);
    const data = Buffer.from(mem.readFile(path));
    const encoding = typeof options === "string" ? options : options?.encoding;
    if (!encoding || encoding === "buffer") return data;
    return data.toString(encoding === "utf-8" ? "utf8" : encoding);
  }

  function writeFileSync(p: PathLike, data: unknown, options?: Encoding | { encoding?: Encoding; mode?: number; flag?: string }): void {
    const path = resolve(p);
    const flag = typeof options === "object" && options ? options.flag : undefined;
    const parsed = flagsOf(flag ?? "w");
    if (parsed.excl && mem.has(path)) throw fsError("EEXIST", "open", path);
    if (parsed.append) {
      mem.appendFile(path, toBytes(data, typeof options === "string" ? options : options?.encoding));
      return;
    }
    const mode = typeof options === "object" && options?.mode ? options.mode : 0o666;
    mem.writeFile(path, toBytes(data, typeof options === "string" ? options : options?.encoding), mode);
  }

  const fs: NodeFs = {
    constants: FS_CONSTANTS,
    accessSync(p, mode = FS_CONSTANTS.F_OK) {
      const path = resolve(p);
      const node = mem.stat(path).node;
      if ((mode & FS_CONSTANTS.W_OK) && mem.isReadonly(path)) throw fsError("EROFS", "access", path);
      if ((mode & FS_CONSTANTS.X_OK) && node.kind === "file" && (node.mode & 0o111) === 0) {
        throw fsError("EACCES", "access", path);
      }
    },
    appendFileSync(p, data, options) {
      writeFileSync(p, data, { ...(typeof options === "object" ? options : { encoding: options }), flag: "a" });
    },
    chmodSync(p, mode) {
      mem.chmod(resolve(p), mode);
    },
    chownSync(p, uid, gid) {
      mem.chown(resolve(p), uid, gid, true);
    },
    lchownSync(p, uid, gid) {
      mem.chown(resolve(p), uid, gid, false);
    },
    closeSync(fd: number) {
      if (!fds[fd]) throw fsError("EBADF", "close");
      fds[fd] = undefined;
    },
    copyFileSync(src, dest, mode = 0) {
      const from = resolve(src);
      const to = resolve(dest);
      if ((mode & FS_CONSTANTS.COPYFILE_EXCL) && mem.has(to)) throw fsError("EEXIST", "copyfile", to);
      mem.copy(from, to, false);
    },
    cpSync(src, dest, options?: { recursive?: boolean; force?: boolean }) {
      mem.copy(resolve(src), resolve(dest), options?.recursive === true);
    },
    existsSync(p) {
      try {
        mem.stat(resolve(p));
        return true;
      } catch {
        return false;
      }
    },
    fchmodSync(fd: number, mode: number) {
      const file = mustFd(fds, fd);
      mem.chmod(file.path, mode);
    },
    fchownSync(fd: number, uid: number, gid: number) {
      const file = mustFd(fds, fd);
      mem.chown(file.path, uid, gid, true);
    },
    fstatSync(fd: number, options?: { bigint?: boolean }) {
      const file = mustFd(fds, fd);
      return stats(mem.lstat(file.path), options?.bigint === true);
    },
    fsyncSync(fd: number) {
      mustFd(fds, fd);
    },
    ftruncateSync(fd: number, len = 0) {
      const file = mustFd(fds, fd);
      mem.truncate(file.path, len);
    },
    futimesSync(fd: number, _atime: number | Date, mtime: number | Date) {
      const file = mustFd(fds, fd);
      mem.utimes(file.path, toMs(mtime));
    },
    lchmodSync(p, mode) {
      mem.chmod(resolve(p), mode);
    },
    linkSync(existing, next) {
      mem.link(resolve(existing), resolve(next));
    },
    lstatSync(p, options?: { bigint?: boolean }) {
      return stats(mem.lstat(resolve(p)), options?.bigint === true);
    },
    lutimesSync(p, _atime: number | Date, mtime: number | Date) {
      mem.utimes(resolve(p), toMs(mtime));
    },
    mkdirSync(p, options?: { recursive?: boolean; mode?: number } | number) {
      const opts = typeof options === "number" ? { mode: options } : options;
      return mem.mkdir(resolve(p), opts);
    },
    mkdtempSync(prefix: string) {
      const path = `${resolve(prefix)}${Math.random().toString(16).slice(2, 8)}`;
      mem.mkdir(path);
      return path;
    },
    openSync(p, flags?: string | number, mode = 0o666) {
      const path = resolve(p);
      const parsed = flagsOf(flags);
      if (parsed.excl && mem.has(path)) throw fsError("EEXIST", "open", path);
      if (!mem.has(path)) {
        if (!parsed.create) throw fsError("ENOENT", "open", path);
        mem.writeFile(path, new Uint8Array(), typeof mode === "number" ? mode : 0o666);
      } else if (parsed.trunc && parsed.write) {
        mem.writeFile(path, new Uint8Array(), mem.lstat(path).mode);
      }
      if (parsed.write && mem.isReadonly(path)) throw fsError("EROFS", "open", path);
      const fd = fds.length;
      fds.push({ path, flags: parsed, offset: parsed.append ? mem.readFile(path).length : 0 });
      return fd;
    },
    opendirSync(p: PathLike) {
      const path = resolve(p);
      const entries = mem.readdir(path);
      let index = 0;
      return {
        path,
        readSync() {
          const next = entries[index++];
          return next ? dirent(next.name, next.node) : null;
        },
        closeSync() {
          index = entries.length;
        },
        async *[Symbol.asyncIterator]() {
          for (const entry of entries) yield dirent(entry.name, entry.node);
        },
      };
    },
    readSync(fd: number, buffer: Buffer, offset = 0, length = buffer.length - offset, position: number | null = null) {
      const file = mustFd(fds, fd);
      const data = mem.readFile(file.path);
      const at = position == null || position < 0 ? file.offset : position;
      const n = Math.max(0, Math.min(length, data.length - at));
      Buffer.from(data).copy(buffer, offset, at, at + n);
      if (position == null || position < 0) file.offset = at + n;
      return n;
    },
    readdirSync(p: PathLike, options?: { withFileTypes?: boolean; encoding?: string }) {
      const path = resolve(p);
      const entries = mem.readdir(path);
      if (options?.withFileTypes) return entries.map((entry) => dirent(entry.name, entry.node));
      return entries.map((entry) => entry.name);
    },
    readFileSync,
    readlinkSync(p: PathLike, options?: Encoding | { encoding?: Encoding }) {
      const node = mem.lstat(resolve(p));
      if (node.kind !== "symlink") throw fsError("EINVAL", "readlink", resolve(p));
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (encoding === "buffer") return Buffer.from(node.target ?? "");
      return node.target ?? "";
    },
    realpathSync(p: PathLike, options?: Encoding | { encoding?: Encoding }) {
      const path = mem.realpath(resolve(p));
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (!encoding || encoding === "utf8" || encoding === "utf-8") return path;
      return Buffer.from(path);
    },
    renameSync(from, to) {
      mem.rename(resolve(from), resolve(to));
    },
    rmSync(p, options?: { recursive?: boolean; force?: boolean }) {
      mem.rm(resolve(p), options);
    },
    rmdirSync(p, options?: { recursive?: boolean }) {
      if (options?.recursive) mem.rm(resolve(p), { recursive: true });
      else mem.rmdir(resolve(p));
    },
    statSync(p, options?: { bigint?: boolean }) {
      return stats(mem.stat(resolve(p)).node, options?.bigint === true);
    },
    statfsSync() {
      return {
        type: 0xef53,
        bsize: 4096,
        blocks: 8_000_000,
        bfree: 6_000_000,
        bavail: 6_000_000,
        files: 2_000_000,
        ffree: 1_000_000,
      };
    },
    symlinkSync(target, path) {
      mem.symlink(String(target), resolve(path));
    },
    truncateSync(p, len = 0) {
      mem.truncate(resolve(p), len);
    },
    unlinkSync(p) {
      mem.unlink(resolve(p));
    },
    utimesSync(p, _atime: number | Date, mtime: number | Date) {
      mem.utimes(resolve(p), toMs(mtime));
    },
    writeSync(fd: number, buffer: Buffer | string, offset?: number, length?: number, position?: number | null) {
      const file = mustFd(fds, fd);
      if (!file.flags.write) throw fsError("EBADF", "write");
      const bytes = typeof buffer === "string" ? Buffer.from(buffer) : Buffer.from(buffer);
      const start = typeof buffer === "string" ? 0 : (offset ?? 0);
      const end = typeof buffer === "string" ? bytes.length : start + (length ?? bytes.length - start);
      const chunk = bytes.subarray(start, end);
      const current = Buffer.from(mem.readFile(file.path));
      const at = position == null || position < 0 ? file.offset : position;
      const next = Buffer.alloc(Math.max(current.length, at + chunk.length));
      current.copy(next);
      Buffer.from(chunk).copy(next, at);
      mem.writeFile(file.path, next, mem.lstat(file.path).mode);
      if (position == null || position < 0) file.offset = at + chunk.length;
      return chunk.length;
    },
    writeFileSync,
    createReadStream(p: PathLike, options?: { start?: number; end?: number; encoding?: BufferEncoding }) {
      const data = Buffer.from(mem.readFile(resolve(p)));
      const start = options?.start ?? 0;
      const end = options?.end == null ? data.length : options.end + 1;
      const slice = data.subarray(start, end);
      return Readable.from(options?.encoding ? [slice.toString(options.encoding)] : [slice]);
    },
    createWriteStream(p: PathLike, options?: { flags?: string; encoding?: BufferEncoding }) {
      const chunks: Buffer[] = [];
      const path = resolve(p);
      return new Writable({
        write(chunk, encoding, callback) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
          callback();
        },
        final(callback) {
          try {
            writeFileSync(path, Buffer.concat(chunks), { flag: options?.flags ?? "w", encoding: options?.encoding });
            callback();
          } catch (error) {
            callback(error as Error);
          }
        },
      });
    },
    watch(p: PathLike, options?: { persistent?: boolean } | WatchListener, listener?: WatchListener) {
      const path = resolve(p);
      const cb = typeof options === "function" ? options : listener;
      const emitter = new EventEmitter();
      const stop = mem.watch(path, (event, filename) => {
        emitter.emit(event, filename);
        cb?.(event, filename);
      });
      return Object.assign(emitter, {
        close() {
          stop();
          emitter.emit("close");
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      });
    },
    watchFile(p: PathLike, options?: { interval?: number } | ((curr: unknown, prev: unknown) => void), listener?: (curr: unknown, prev: unknown) => void) {
      const path = resolve(p);
      const cb = typeof options === "function" ? options : listener;
      if (!cb) return;
      let prev = fs.existsSync(path) ? fs.statSync(path) : stats(missingNode(), false);
      const stop = mem.watch(path, () => {
        const curr = fs.existsSync(path) ? fs.statSync(path) : stats(missingNode(), false);
        cb(curr, prev);
        prev = curr;
      });
      fileWatches.set(`${path}:${cb}`, stop);
    },
    unwatchFile(p: PathLike, listener?: (curr: unknown, prev: unknown) => void) {
      const path = resolve(p);
      if (!listener) return;
      const key = `${path}:${listener}`;
      fileWatches.get(key)?.();
      fileWatches.delete(key);
    },
    exists(p: PathLike, cb: (exists: boolean) => void) {
      queueMicrotask(() => cb(fs.existsSync(p)));
    },
    read(fd, buffer, options, cb) {
      callback(cb ?? options, () => {
        const offset = typeof options === "object" ? (options.offset ?? 0) : 0;
        const length = typeof options === "object" ? (options.length ?? buffer.length - offset) : buffer.length - offset;
        const position = typeof options === "object" ? (options.position ?? null) : null;
        const bytesRead = fs.readSync(fd, buffer, offset, length, position);
        return [bytesRead, buffer];
      });
    },
    write(fd, buffer, options, cb) {
      const callbackFn = typeof options === "function" ? options : cb;
      callback(callbackFn, () => {
        const written = fs.writeSync(fd, buffer);
        return [written, buffer];
      });
    },
    promises: undefined as unknown as NodeFsPromises,
  };

  const fileWatches = new Map<string, () => void>();

  const asyncNames = [
    "access", "appendFile", "chmod", "chown", "copyFile", "cp", "lchmod", "lchown", "link", "lstat",
    "lutimes", "mkdir", "mkdtemp", "open", "opendir", "readdir", "readFile", "readlink", "realpath",
    "rename", "rm", "rmdir", "stat", "statfs", "symlink", "truncate", "unlink", "utimes", "writeFile",
  ] as const;

  for (const name of asyncNames) {
    const sync = `${name}Sync` as keyof NodeFs;
    const fn = fs[sync] as (...args: unknown[]) => unknown;
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const cb = args.at(-1);
      const rest = typeof cb === "function" ? args.slice(0, -1) : args;
      const run = async () => {
        if (name === "readFile" || name === "stat" || name === "lstat" || name === "readdir" || name === "access") {
          await ensureLoaded(resolve(rest[0] as PathLike));
        }
        return fn(...rest);
      };
      if (typeof cb === "function") {
        run().then(
          (value) => (cb as Callback)(null, value),
          (error) => (cb as Callback)(error),
        );
        return;
      }
      return run();
    };
  }

  const realpath = fs.realpath as ((...args: unknown[]) => unknown) & { native?: unknown };
  realpath.native = realpath;

  fs.promises = new Proxy(fs, {
    get(target, prop) {
      if (prop === "constants") return FS_CONSTANTS;
      if (prop === "watch") return target.watch;
      const value = (target as unknown as Record<string, unknown>)[String(prop)];
      return value;
    },
  }) as unknown as NodeFsPromises;

  return { fs, promises: fs.promises };
}

function mustFd(fds: Array<OpenFile | undefined>, fd: number): OpenFile {
  const file = fds[fd];
  if (!file) throw fsError("EBADF", "read");
  return file;
}

function missingNode(): MemNode {
  return { kind: "file", mode: 0, mtimeMs: 0, uid: 0, gid: 0, ino: 0, content: { bytes: new Uint8Array() } };
}

function toMs(value: number | Date): number {
  return value instanceof Date ? value.getTime() : value > 1e12 ? value : value * 1000;
}

function toBytes(data: unknown, encoding?: Encoding | null): Uint8Array {
  if (typeof data === "string") return Buffer.from(data, encoding && encoding !== "buffer" ? encoding : "utf8");
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw fsError("EINVAL", "write");
}

function pathToString(p: PathLike): string {
  if (typeof p === "string") return p;
  if (p instanceof URL) return p.pathname;
  return Buffer.from(p).toString();
}

function callback(cb: unknown, fn: () => unknown[] | unknown): void {
  queueMicrotask(() => {
    try {
      const value = fn();
      if (Array.isArray(value)) (cb as Callback)(null, ...value);
      else (cb as Callback)(null, value);
    } catch (error) {
      (cb as Callback)(error);
    }
  });
}

type PathLike = string | Buffer | URL;
type Encoding = BufferEncoding | "buffer";

export interface NodeFs {
  constants: typeof FS_CONSTANTS;
  promises: NodeFsPromises;
  accessSync(p: PathLike, mode?: number): void;
  appendFileSync(p: PathLike, data: unknown, options?: Encoding | { encoding?: Encoding; mode?: number; flag?: string }): void;
  chmodSync(p: PathLike, mode: number): void;
  chownSync(p: PathLike, uid: number, gid: number): void;
  lchownSync(p: PathLike, uid: number, gid: number): void;
  closeSync(fd: number): void;
  copyFileSync(src: PathLike, dest: PathLike, mode?: number): void;
  cpSync(src: PathLike, dest: PathLike, options?: { recursive?: boolean; force?: boolean }): void;
  existsSync(p: PathLike): boolean;
  fchmodSync(fd: number, mode: number): void;
  fchownSync(fd: number, uid: number, gid: number): void;
  fstatSync(fd: number, options?: { bigint?: boolean }): unknown;
  fsyncSync(fd: number): void;
  ftruncateSync(fd: number, len?: number): void;
  futimesSync(fd: number, atime: number | Date, mtime: number | Date): void;
  lchmodSync(p: PathLike, mode: number): void;
  linkSync(existing: PathLike, next: PathLike): void;
  lstatSync(p: PathLike, options?: { bigint?: boolean }): unknown;
  lutimesSync(p: PathLike, atime: number | Date, mtime: number | Date): void;
  mkdirSync(p: PathLike, options?: { recursive?: boolean; mode?: number } | number): string | undefined;
  mkdtempSync(prefix: string): string;
  openSync(p: PathLike, flags?: string | number, mode?: number): number;
  opendirSync(p: PathLike): unknown;
  readSync(fd: number, buffer: Buffer, offset?: number, length?: number, position?: number | null): number;
  readdirSync(p: PathLike, options?: { withFileTypes?: boolean; encoding?: string }): unknown;
  readFileSync(p: PathLike, options?: Encoding | { encoding?: Encoding | null; flag?: string } | null): string | Buffer;
  readlinkSync(p: PathLike, options?: Encoding | { encoding?: Encoding }): string | Buffer;
  realpathSync(p: PathLike, options?: Encoding | { encoding?: Encoding }): string | Buffer;
  renameSync(from: PathLike, to: PathLike): void;
  rmSync(p: PathLike, options?: { recursive?: boolean; force?: boolean }): void;
  rmdirSync(p: PathLike, options?: { recursive?: boolean }): void;
  statSync(p: PathLike, options?: { bigint?: boolean }): unknown;
  statfsSync(): unknown;
  symlinkSync(target: PathLike, path: PathLike): void;
  truncateSync(p: PathLike, len?: number): void;
  unlinkSync(p: PathLike): void;
  utimesSync(p: PathLike, atime: number | Date, mtime: number | Date): void;
  writeSync(fd: number, buffer: Buffer | string, offset?: number, length?: number, position?: number | null): number;
  writeFileSync(p: PathLike, data: unknown, options?: Encoding | { encoding?: Encoding; mode?: number; flag?: string }): void;
  createReadStream(p: PathLike, options?: { start?: number; end?: number; encoding?: BufferEncoding }): Readable;
  createWriteStream(p: PathLike, options?: { flags?: string; encoding?: BufferEncoding }): Writable;
  watch(p: PathLike, options?: { persistent?: boolean } | WatchListener, listener?: WatchListener): EventEmitter & { close(): void };
  watchFile(p: PathLike, options?: { interval?: number } | ((curr: unknown, prev: unknown) => void), listener?: (curr: unknown, prev: unknown) => void): void;
  unwatchFile(p: PathLike, listener?: (curr: unknown, prev: unknown) => void): void;
  exists(p: PathLike, cb: (exists: boolean) => void): void;
  read(fd: number, buffer: Buffer, options: { offset?: number; length?: number; position?: number | null } | Callback, cb?: Callback): void;
  write(fd: number, buffer: Buffer | string, options: unknown, cb?: Callback): void;
  [key: string]: unknown;
}

export type NodeFsPromises = NodeFs;

export { encodeBase64 };
