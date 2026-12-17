import { fsError } from "./errors.js";
import { normalizeAbs, posix } from "./paths.js";

export type MemKind = "file" | "dir" | "symlink";

interface SharedBytes {
  bytes: Uint8Array;
}

export interface MemNode {
  kind: MemKind;
  mode: number;
  mtimeMs: number;
  uid: number;
  gid: number;
  ino: number;
  content?: SharedBytes;
  target?: string;
}

export type FsOp =
  | { op: "write"; path: string; data: Uint8Array; mode: number; mtimeMs: number }
  | { op: "mkdir"; path: string; mode: number }
  | { op: "unlink"; path: string }
  | { op: "rmdir"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "symlink"; path: string; target: string }
  | { op: "chmod"; path: string; mode: number }
  | { op: "utimes"; path: string; mtimeMs: number };

export interface SnapshotNode {
  path: string;
  kind: MemKind;
  mode: number;
  mtimeMs?: number;
  dataBase64?: string;
  target?: string;
  /** Share identity for hard links inside one snapshot. */
  linkId?: string;
}

export interface WatchListener {
  (event: "rename" | "change", filename: string | null): void;
}

interface Watcher {
  path: string;
  listener: WatchListener;
}

/**
 * In-memory POSIX tree used by the emulated node process.
 * Paths under `readonlyPrefixes` reject every mutation with `EROFS`.
 * Mutations are journaled so the host can replay them onto the workspace
 * after the script exits.
 */
export class MemoryFs {
  private nodes = new Map<string, MemNode>();
  private ino = 1;
  readonly ops: FsOp[] = [];
  private readonly watchers: Watcher[] = [];
  private readonly prefixes: string[];

  constructor(readonlyPrefixes: readonly string[] = []) {
    this.prefixes = readonlyPrefixes.map((prefix) => normalizeAbs(prefix));
    this.nodes.set("/", { kind: "dir", mode: 0o755, mtimeMs: Date.now(), uid: 0, gid: 0, ino: this.ino++ });
  }

  /** Insert a file the bridge fetched. Not a user write, so it is not journaled. */
  seed(path: string, data: Uint8Array, mode = 0o644): void {
    const full = normalizeAbs(path);
    this.ensureParents(full, false);
    this.nodes.set(full, { ...this.fresh("file", mode, Date.now()), content: { bytes: data } });
  }

  load(nodes: readonly SnapshotNode[]): void {
    const shared = new Map<string, SharedBytes>();
    for (const node of nodes) {
      const path = normalizeAbs(node.path);
      this.ensureParents(path, false);
      if (node.kind === "dir") {
        this.nodes.set(path, this.fresh("dir", node.mode || 0o755, node.mtimeMs));
        continue;
      }
      if (node.kind === "symlink") {
        this.nodes.set(path, { ...this.fresh("symlink", node.mode || 0o777, node.mtimeMs), target: node.target ?? "" });
        continue;
      }
      const bytes = decode(node.dataBase64);
      const content = node.linkId
        ? (shared.get(node.linkId) ?? shared.set(node.linkId, { bytes }).get(node.linkId)!)
        : { bytes };
      this.nodes.set(path, { ...this.fresh("file", node.mode || 0o644, node.mtimeMs), content });
    }
  }

  isReadonly(path: string): boolean {
    const full = normalizeAbs(path);
    return this.prefixes.some((prefix) => full === prefix || full.startsWith(`${prefix}/`));
  }

  has(path: string): boolean {
    return this.nodes.has(normalizeAbs(path));
  }

  lstat(path: string): MemNode {
    const node = this.nodes.get(normalizeAbs(path));
    if (!node) throw fsError("ENOENT", "lstat", path);
    return node;
  }

  stat(path: string): { node: MemNode; path: string } {
    return this.follow(path, "stat", 0);
  }

  private follow(path: string, syscall: string, depth: number): { node: MemNode; path: string } {
    if (depth > 16) throw fsError("ELOOP", syscall, path);
    const full = normalizeAbs(path);
    const node = this.nodes.get(full);
    if (!node) throw fsError("ENOENT", syscall, path);
    if (node.kind !== "symlink") return { node, path: full };
    const next = node.target?.startsWith("/") ? node.target : posix.join(posix.dirname(full), node.target ?? "");
    return this.follow(next, syscall, depth + 1);
  }

  realpath(path: string): string {
    return this.follow(path, "realpath", 0).path;
  }

  readFile(path: string): Uint8Array {
    const { node, path: full } = this.follow(path, "open", 0);
    if (node.kind === "dir") throw fsError("EISDIR", "read", full);
    return node.content?.bytes ?? new Uint8Array();
  }

  readdir(path: string): Array<{ name: string; node: MemNode }> {
    const { node, path: full } = this.follow(path, "scandir", 0);
    if (node.kind !== "dir") throw fsError("ENOTDIR", "scandir", full);
    const prefix = full === "/" ? "/" : `${full}/`;
    const names = new Map<string, MemNode>();
    for (const [key, child] of this.nodes) {
      if (!key.startsWith(prefix) || key === full) continue;
      const rest = key.slice(prefix.length);
      if (rest.includes("/")) continue;
      names.set(rest, child);
    }
    return [...names.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, child]) => ({ name, node: child }));
  }

  writeFile(path: string, data: Uint8Array, mode = 0o644, syscall = "open"): void {
    const full = this.writable(path, syscall);
    const parent = posix.dirname(full);
    const parentNode = this.nodes.get(parent);
    if (!parentNode) throw fsError("ENOENT", syscall, full);
    if (parentNode.kind !== "dir") throw fsError("ENOTDIR", syscall, parent);
    const existing = this.nodes.get(full);
    if (existing?.kind === "dir") throw fsError("EISDIR", syscall, full);
    if (existing?.kind === "symlink") {
      this.writeFile(this.realpath(full), data, mode, syscall);
      return;
    }
    const content = existing?.content ?? { bytes: data };
    content.bytes = data;
    const node = existing?.kind === "file"
      ? { ...existing, content, mode: mode & 0o777, mtimeMs: Date.now() }
      : { ...this.fresh("file", mode, Date.now()), content };
    this.nodes.set(full, node);
    this.ops.push({ op: "write", path: full, data, mode: node.mode, mtimeMs: node.mtimeMs });
    this.emit(full, "change");
  }

  appendFile(path: string, data: Uint8Array): void {
    const full = normalizeAbs(path);
    const existing = this.nodes.get(full);
    const prev = existing?.kind === "file" ? (existing.content?.bytes ?? new Uint8Array()) : new Uint8Array();
    if (!existing && this.isReadonly(full)) throw fsError("EROFS", "open", full);
    const next = new Uint8Array(prev.length + data.length);
    next.set(prev);
    next.set(data, prev.length);
    this.writeFile(full, next, existing?.mode ?? 0o644);
  }

  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): string | undefined {
    const full = normalizeAbs(path);
    if (this.nodes.has(full)) {
      const node = this.nodes.get(full)!;
      if (options?.recursive && (node.kind === "dir" || node.kind === "symlink")) return undefined;
      throw fsError("EEXIST", "mkdir", full);
    }
    const mode = options?.mode ?? 0o755;
    if (options?.recursive) {
      const parts = full.split("/").filter(Boolean);
      let acc = "";
      let created: string | undefined;
      for (const part of parts) {
        acc += `/${part}`;
        if (this.nodes.has(acc)) {
          if (this.nodes.get(acc)?.kind !== "dir") throw fsError("ENOTDIR", "mkdir", acc);
          continue;
        }
        this.guard(acc, "mkdir");
        this.nodes.set(acc, this.fresh("dir", mode, Date.now()));
        this.ops.push({ op: "mkdir", path: acc, mode });
        this.emit(acc, "rename");
        created ??= acc;
      }
      return created;
    }
    this.guard(full, "mkdir");
    const parent = this.nodes.get(posix.dirname(full));
    if (!parent) throw fsError("ENOENT", "mkdir", full);
    if (parent.kind !== "dir") throw fsError("ENOTDIR", "mkdir", posix.dirname(full));
    this.nodes.set(full, this.fresh("dir", mode, Date.now()));
    this.ops.push({ op: "mkdir", path: full, mode });
    this.emit(full, "rename");
    return full;
  }

  unlink(path: string): void {
    const full = this.writable(path, "unlink");
    const node = this.nodes.get(full);
    if (!node) throw fsError("ENOENT", "unlink", full);
    if (node.kind === "dir") throw fsError("EISDIR", "unlink", full);
    this.nodes.delete(full);
    this.ops.push({ op: "unlink", path: full });
    this.emit(full, "rename");
  }

  rmdir(path: string): void {
    const full = this.writable(path, "rmdir");
    const node = this.nodes.get(full);
    if (!node) throw fsError("ENOENT", "rmdir", full);
    if (node.kind !== "dir") throw fsError("ENOTDIR", "rmdir", full);
    if (this.readdir(full).length) throw fsError("ENOTEMPTY", "rmdir", full);
    this.nodes.delete(full);
    this.ops.push({ op: "rmdir", path: full });
    this.emit(full, "rename");
  }

  rm(path: string, options?: { recursive?: boolean; force?: boolean }): void {
    const full = normalizeAbs(path);
    const node = this.nodes.get(full);
    if (!node) {
      if (options?.force) return;
      throw fsError("ENOENT", "rm", full);
    }
    if (node.kind === "dir") {
      if (!options?.recursive) throw fsError("EISDIR", "rm", full);
      for (const child of this.readdir(full)) this.rm(posix.join(full, child.name), options);
      this.rmdir(full);
      return;
    }
    this.unlink(full);
  }

  rename(from: string, to: string): void {
    const src = normalizeAbs(from);
    const dest = this.writable(to, "rename");
    this.guard(src, "rename");
    const node = this.nodes.get(src);
    if (!node) throw fsError("ENOENT", "rename", src);
    if (src === dest) return;
    const existing = this.nodes.get(dest);
    if (existing?.kind === "dir" && this.readdir(dest).length) throw fsError("ENOTEMPTY", "rename", dest);
    if (existing) this.nodes.delete(dest);
    this.nodes.set(dest, node);
    this.nodes.delete(src);
    const prefix = `${src}/`;
    const moved: Array<[string, MemNode]> = [];
    for (const [key, child] of this.nodes) {
      if (key.startsWith(prefix)) moved.push([key, child]);
    }
    for (const [key, child] of moved) {
      this.nodes.delete(key);
      this.nodes.set(dest + key.slice(src.length), child);
    }
    this.ops.push({ op: "rename", from: src, to: dest });
    this.emit(src, "rename");
    this.emit(dest, "rename");
  }

  symlink(target: string, path: string): void {
    const full = this.writable(path, "symlink");
    if (this.nodes.has(full)) throw fsError("EEXIST", "symlink", full);
    const parent = this.nodes.get(posix.dirname(full));
    if (!parent) throw fsError("ENOENT", "symlink", full);
    if (parent.kind !== "dir") throw fsError("ENOTDIR", "symlink", posix.dirname(full));
    this.nodes.set(full, { ...this.fresh("symlink", 0o777, Date.now()), target });
    this.ops.push({ op: "symlink", path: full, target });
    this.emit(full, "rename");
  }

  link(existing: string, path: string): void {
    const src = this.follow(existing, "link", 0);
    if (src.node.kind !== "file" || !src.node.content) throw fsError("EPERM", "link", existing);
    const full = this.writable(path, "link");
    if (this.nodes.has(full)) throw fsError("EEXIST", "link", full);
    this.nodes.set(full, { ...src.node, ino: src.node.ino });
    this.ops.push({ op: "write", path: full, data: src.node.content.bytes, mode: src.node.mode, mtimeMs: Date.now() });
  }

  chmod(path: string, mode: number): void {
    const full = this.writable(path, "chmod");
    const { node, path: real } = this.follow(full, "chmod", 0);
    node.mode = mode & 0o777;
    node.mtimeMs = Date.now();
    this.ops.push({ op: "chmod", path: real, mode: node.mode });
  }

  chown(path: string, uid: number, gid: number, follow = true): void {
    const node = follow ? this.follow(path, "chown", 0).node : this.lstat(path);
    this.guard(normalizeAbs(path), "chown");
    node.uid = uid;
    node.gid = gid;
  }

  utimes(path: string, mtimeMs: number): void {
    const { node, path: real } = this.follow(path, "utime", 0);
    this.guard(real, "utime");
    node.mtimeMs = mtimeMs;
    this.ops.push({ op: "utimes", path: real, mtimeMs });
  }

  truncate(path: string, size: number): void {
    const data = this.readFile(path);
    const next = new Uint8Array(Math.max(0, size));
    next.set(data.subarray(0, next.length));
    this.writeFile(path, next, this.stat(path).node.mode);
  }

  copy(from: string, to: string, recursive = false): void {
    const { node, path: real } = this.follow(from, "copyfile", 0);
    if (node.kind === "dir") {
      if (!recursive) throw fsError("EISDIR", "copyfile", real);
      this.mkdir(to, { recursive: true });
      for (const child of this.readdir(real)) this.copy(posix.join(real, child.name), posix.join(normalizeAbs(to), child.name), true);
      return;
    }
    this.writeFile(to, this.readFile(real), node.mode);
  }

  watch(path: string, listener: WatchListener): () => void {
    const full = normalizeAbs(path);
    const watcher = { path: full, listener };
    this.watchers.push(watcher);
    return () => {
      const index = this.watchers.indexOf(watcher);
      if (index >= 0) this.watchers.splice(index, 1);
    };
  }

  private emit(path: string, event: "rename" | "change"): void {
    const name = posix.basename(path);
    for (const watcher of [...this.watchers]) {
      if (watcher.path === path || watcher.path === posix.dirname(path) || path.startsWith(`${watcher.path}/`)) {
        watcher.listener(event, watcher.path === path ? null : name);
      }
    }
  }

  private writable(path: string, syscall: string): string {
    const full = normalizeAbs(path);
    this.guard(full, syscall);
    return full;
  }

  private guard(path: string, syscall: string): void {
    if (this.isReadonly(path)) throw fsError("EROFS", syscall, path);
  }

  private ensureParents(path: string, record: boolean): void {
    const parts = normalizeAbs(path).split("/").filter(Boolean);
    parts.pop();
    let acc = "";
    for (const part of parts) {
      acc += `/${part}`;
      if (!this.nodes.has(acc)) {
        this.nodes.set(acc, this.fresh("dir", 0o755, Date.now()));
        if (record) this.ops.push({ op: "mkdir", path: acc, mode: 0o755 });
      }
    }
  }

  private fresh(kind: MemKind, mode: number, mtimeMs?: number): MemNode {
    return {
      kind,
      mode: mode & 0o777,
      mtimeMs: mtimeMs ?? Date.now(),
      uid: 1000,
      gid: 1000,
      ino: this.ino++,
    };
  }
}

function decode(value: string | undefined): Uint8Array {
  if (!value) return new Uint8Array();
  const raw = Buffer.from(value, "base64");
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
