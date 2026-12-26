import { Buffer } from "node:buffer";

import { FS_MESSAGE_BYTES } from "./limits.js";
import { normalizeAbs, posix } from "./paths.js";
import type { FsBridge } from "./promise-fs.js";
import { emptySnapshot, putDir, putFile, putSymlink, type TscSnapshot } from "./sync-fs.js";

const SKIP_DIRS = new Set([".git", ".hg", ".svn", ".mjolnir"]);
const NODE_MODULE_FILE = /(?:^|\/)(?:package\.json|tsconfig(?:\..+)?\.json)$|\.d\.(?:ts|mts|cts)$/i;
const TYPESCRIPT_LIB = /\/node_modules\/(?:@typescript\/[^/]+|typescript(?:-js)?)\/lib\//;

export interface PreloadOptions {
  cwd: string;
  args: readonly string[];
  env?: Record<string, string>;
  compilerPath: string;
  extraPaths?: readonly string[];
}

/**
 * Pull the files `tsc` needs into a snapshot. Workspace sources are loaded
 * in full. `node_modules` contributes listings, package metadata, typings,
 * and the TypeScript lib folder; other package files are filled in later
 * if the compiler actually stats or reads them.
 */
export async function preloadTscSnapshot(bridge: FsBridge, options: PreloadOptions): Promise<TscSnapshot> {
  const snapshot = emptySnapshot(readonlyPrefixes(options.cwd));
  const seen = new Set<string>();
  const cwd = normalizeAbs(options.cwd);
  await walk(bridge, snapshot, seen, cwd, "workspace");
  const libDir = posix.dirname(options.compilerPath);
  await walk(bridge, snapshot, seen, libDir, "typescript-lib");
  await loadLocale(bridge, snapshot, libDir, options);
  for (const extra of options.extraPaths ?? []) {
    await loadPath(bridge, snapshot, extra);
  }
  await loadPath(bridge, snapshot, options.compilerPath);
  return snapshot;
}

/** Fetch missed paths that actually exist. Returns how many nodes were added. */
export async function fillTscMisses(bridge: FsBridge, snapshot: TscSnapshot, misses: Iterable<string>): Promise<number> {
  let added = 0;
  for (const raw of misses) {
    const path = normalizeAbs(raw);
    const existing = snapshot.nodes[path];
    if (existing && !(existing.kind === "file" && existing.unloaded)) continue;
    const loaded = await loadPath(bridge, snapshot, path);
    if (loaded) added += 1;
  }
  return added;
}

export async function readBridgeFile(bridge: FsBridge, path: string): Promise<Uint8Array | null> {
  const stated = await bridge.call("stat", { path });
  if (stated.error || !stated.stat || stated.stat.kind !== "file") return null;
  const size = stated.stat.size ?? 0;
  if (size > 0 && size <= FS_MESSAGE_BYTES) {
    const message = await bridge.call("read", { path });
    if (message.error === "ERR_FS_FILE_TOO_LARGE") {
      return readRanges(bridge, path, Number.POSITIVE_INFINITY);
    }
    if (message.error) return null;
    return decode(message.dataBase64);
  }
  return readRanges(bridge, path, size > 0 ? size : Number.POSITIVE_INFINITY);
}

async function readRanges(bridge: FsBridge, path: string, size: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < size) {
    const length = Math.min(FS_MESSAGE_BYTES, size - offset);
    const message = await bridge.call("read", { path, offset, length });
    if (message.error) return offset === 0 ? null : concat(chunks);
    const chunk = decode(message.dataBase64);
    chunks.push(chunk);
    offset += chunk.byteLength;
    if (chunk.byteLength === 0 || chunk.byteLength < length) break;
  }
  return concat(chunks);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

async function walk(
  bridge: FsBridge,
  snapshot: TscSnapshot,
  seen: Set<string>,
  dir: string,
  mode: "workspace" | "node_modules" | "typescript-lib",
): Promise<void> {
  const full = normalizeAbs(dir);
  if (seen.has(full)) return;
  seen.add(full);
  const listed = await bridge.call("readdir", { path: full });
  if (listed.error) return;
  putDir(snapshot, full);
  for (const entry of listed.entries ?? []) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const child = posix.join(full, entry.name);
    if (entry.kind === "symlink") {
      const link = await bridge.call("readlink", { path: child });
      if (!link.error && link.target) putSymlink(snapshot, child, link.target);
      const followed = await bridge.call("stat", { path: child });
      if (followed.stat?.kind === "dir") {
        await walk(bridge, snapshot, seen, child, nextMode(mode, child));
      } else if (followed.stat?.kind === "file" && shouldLoadFile(child, mode)) {
        await loadFile(bridge, snapshot, child, followed.stat.mtimeMs, followed.stat.mode);
      }
      continue;
    }
    if (entry.kind === "dir") {
      if (entry.name === "node_modules" && mode === "workspace") {
        await walk(bridge, snapshot, seen, child, "node_modules");
      } else {
        await walk(bridge, snapshot, seen, child, nextMode(mode, child));
      }
      continue;
    }
    if (shouldLoadFile(child, mode)) {
      const stated = await bridge.call("stat", { path: child });
      await loadFile(bridge, snapshot, child, stated.stat?.mtimeMs ?? Date.now(), stated.stat?.mode ?? 0o644);
    } else {
      snapshot.nodes[child] = { kind: "file", dataBase64: "", mtimeMs: Date.now(), mode: 0o644, unloaded: true };
    }
  }
}

function nextMode(mode: "workspace" | "node_modules" | "typescript-lib", path: string): "workspace" | "node_modules" | "typescript-lib" {
  if (TYPESCRIPT_LIB.test(`${path}/`)) return "typescript-lib";
  if (path.includes("/node_modules/")) return "node_modules";
  return mode;
}

function shouldLoadFile(path: string, mode: "workspace" | "node_modules" | "typescript-lib"): boolean {
  if (mode === "workspace" || mode === "typescript-lib") return true;
  if (TYPESCRIPT_LIB.test(path)) return true;
  return NODE_MODULE_FILE.test(path);
}

async function loadPath(bridge: FsBridge, snapshot: TscSnapshot, path: string): Promise<boolean> {
  const full = normalizeAbs(path);
  const lstated = await bridge.call("lstat", { path: full });
  if (lstated.error || !lstated.stat) return false;
  if (lstated.stat.kind === "symlink") {
    const link = await bridge.call("readlink", { path: full });
    if (link.target) putSymlink(snapshot, full, link.target, lstated.stat.mtimeMs);
  }
  const stated = await bridge.call("stat", { path: full });
  if (stated.error || !stated.stat) return Boolean(snapshot.nodes[full]);
  if (stated.stat.kind === "dir") {
    putDir(snapshot, full, stated.stat.mtimeMs);
    const listed = await bridge.call("readdir", { path: full });
    for (const entry of listed.entries ?? []) {
      const child = posix.join(full, entry.name);
      if (entry.kind === "dir") putDir(snapshot, child);
      else if (entry.kind === "symlink") {
        const link = await bridge.call("readlink", { path: child });
        if (link.target) putSymlink(snapshot, child, link.target);
      } else {
        await loadFile(bridge, snapshot, child, Date.now(), 0o644);
      }
    }
    return true;
  }
  await loadFile(bridge, snapshot, full, stated.stat.mtimeMs, stated.stat.mode);
  return true;
}

async function loadFile(
  bridge: FsBridge,
  snapshot: TscSnapshot,
  path: string,
  mtimeMs: number,
  mode: number,
): Promise<void> {
  const data = await readBridgeFile(bridge, path);
  if (!data) return;
  putFile(snapshot, path, data, mtimeMs, mode);
}

async function loadLocale(
  bridge: FsBridge,
  snapshot: TscSnapshot,
  libDir: string,
  options: PreloadOptions,
): Promise<void> {
  const locale = localeOf(options);
  if (!locale) return;
  const file = posix.join(libDir, locale, "diagnosticMessages.generated.json");
  await loadPath(bridge, snapshot, file);
}

function localeOf(options: PreloadOptions): string | null {
  for (let i = 0; i < options.args.length; i += 1) {
    const arg = options.args[i] ?? "";
    if (arg === "--locale" || arg === "-locale") return (options.args[i + 1] ?? "").toLowerCase() || null;
    if (arg.startsWith("--locale=")) return arg.slice("--locale=".length).toLowerCase() || null;
  }
  const env = options.env ?? {};
  const raw = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  const locale = raw.split(".")[0]?.replace("_", "-").toLowerCase() ?? "";
  return locale && locale !== "c" && locale !== "posix" ? locale : null;
}

function readonlyPrefixes(cwd: string): string[] {
  const root = normalizeAbs(cwd);
  return [`${root}/node_modules`, "/workspace/node_modules"];
}

function decode(dataBase64: string | undefined): Uint8Array {
  return new Uint8Array(Buffer.from(dataBase64 ?? "", "base64"));
}
