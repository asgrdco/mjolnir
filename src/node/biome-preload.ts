import { Buffer } from "node:buffer";

import {
  detectChangedBiomeFiles,
  listMatchingFiles,
  writeBiomeRev,
  type BiomeRevScope,
  type BiomeRevStore,
  type VfsQuery,
} from "./biome-changed.js";
import { parseBiomeArgs } from "./biome-cli.js";
import { extendSpecs, mergeBiomeConfig, parseBiomeConfig } from "./biome-config.js";
import { matchGlob } from "./biome-glob.js";
import { BIOME_SNAPSHOT_BYTES } from "./limits.js";
import { normalizeAbs, posix } from "./paths.js";
import type { FsBridge } from "./promise-fs.js";
import { readBridgeFile } from "./tsc-preload.js";

export interface BiomeSnapshotFile {
  path: string;
  content: string;
}

export interface BiomeSnapshot {
  files: BiomeSnapshotFile[];
  configPath: string | null;
  configuration: Record<string, unknown>;
  targets: string[];
  loadedPaths: string[];
  nextRev: number | null;
  bytes: number;
}

export interface PreloadBiomeOptions {
  cwd: string;
  args: readonly string[];
  globs: readonly string[];
  changedOnly: boolean;
  vfs?: VfsQuery;
  revStore?: BiomeRevStore;
}

export class BiomePreloadError extends Error {
  readonly fallback: boolean;
  constructor(message: string, fallback = false) {
    super(message);
    this.fallback = fallback;
  }
}

const CONFIG_NAMES = ["biome.json", "biome.jsonc"];

/**
 * Load only the files Biome will process, plus `biome.json` / `biome.jsonc`.
 * Explicit paths win. With no paths, `changedOnly` keeps the snapshot to
 * matching files whose workspace `rev` is newer than the stored cursor.
 */
export async function preloadBiomeSnapshot(bridge: FsBridge, options: PreloadBiomeOptions): Promise<BiomeSnapshot> {
  const cwd = normalizeAbs(options.cwd);
  const parsed = parseBiomeArgs(options.args);
  const config = await loadConfig(bridge, cwd);
  const resolved = await resolveTargets(bridge, {
    cwd,
    parsedPaths: parsed.paths,
    command: parsed.command,
    globs: options.globs,
    changedOnly: options.changedOnly,
    vfs: options.vfs,
    revStore: options.revStore,
  });
  const ignoreFiles = useIgnoreFile(config.configuration) ? await loadIgnoreFiles(bridge, cwd, resolved.targets) : [];
  const targets = resolved.targets.filter((path) =>
    hostAllowsPath(path, cwd, config.path, config.configuration, ignoreFiles),
  );
  const files: BiomeSnapshotFile[] = [];
  const loaded = new Set<string>();
  if (config.path) {
    files.push({ path: config.path, content: config.text });
    loaded.add(config.path);
    for (const extra of config.extendsPaths) {
      if (loaded.has(extra.path)) continue;
      files.push(extra);
      loaded.add(extra.path);
    }
  }
  for (const ignore of ignoreFiles) {
    if (loaded.has(ignore.path)) continue;
    files.push(ignore);
    loaded.add(ignore.path);
  }
  for (const path of targets) {
    if (loaded.has(path)) continue;
    const bytes = await readBridgeFile(bridge, path);
    if (!bytes) continue;
    files.push({ path, content: new TextDecoder().decode(bytes) });
    loaded.add(path);
  }
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
  if (bytes > BIOME_SNAPSHOT_BYTES) {
    throw new BiomePreloadError(
      `biome: snapshot is ${bytes} bytes, over the ${BIOME_SNAPSHOT_BYTES} byte worker limit`,
      true,
    );
  }
  return {
    files,
    configPath: config.path,
    configuration: config.configuration,
    targets,
    loadedPaths: [...loaded],
    nextRev: resolved.nextRev,
    bytes,
  };
}

export async function recordBiomeRev(store: BiomeRevStore, rev: number, scope: BiomeRevScope): Promise<void> {
  await writeBiomeRev(store, rev, scope);
}

async function resolveTargets(
  bridge: FsBridge,
  options: {
    cwd: string;
    parsedPaths: string[];
    command: string | null;
    globs: readonly string[];
    changedOnly: boolean;
    vfs?: VfsQuery;
    revStore?: BiomeRevStore;
  },
): Promise<{ targets: string[]; nextRev: number | null }> {
  if (options.parsedPaths.length) {
    const out: string[] = [];
    for (const raw of options.parsedPaths) {
      const full = raw.startsWith("/") ? normalizeAbs(raw) : normalizeAbs(posix.join(options.cwd, raw));
      const stated = await bridge.call("stat", { path: full });
      if (stated.error || !stated.stat) {
        throw new BiomePreloadError(`biome: ${raw} does not exist`);
      }
      if (stated.stat.kind === "dir") {
        const nested = await listMatchingFiles(bridge, full, options.globs);
        out.push(...nested);
      } else if (stated.stat.kind === "file") {
        out.push(full);
      } else {
        throw new BiomePreloadError(`biome: ${raw} is not a file or directory`);
      }
    }
    return { targets: [...new Set(out)].sort(), nextRev: null };
  }
  if (options.changedOnly && options.command !== "ci") {
    const detected = await detectChangedBiomeFiles(bridge, {
      cwd: options.cwd,
      globs: options.globs,
      vfs: options.vfs,
      revStore: options.revStore,
    });
    return { targets: detected.changed, nextRev: detected.nextRev };
  }
  const targets = await listMatchingFiles(bridge, options.cwd, options.globs);
  const detected = options.vfs
    ? await detectChangedBiomeFiles(bridge, {
        cwd: options.cwd,
        globs: options.globs,
        vfs: options.vfs,
        revStore: options.revStore,
      })
    : { nextRev: null };
  return { targets, nextRev: detected.nextRev };
}

async function loadConfig(
  bridge: FsBridge,
  cwd: string,
): Promise<{
  path: string | null;
  text: string;
  configuration: Record<string, unknown>;
  extendsPaths: BiomeSnapshotFile[];
}> {
  let dir = cwd;
  for (;;) {
    for (const name of CONFIG_NAMES) {
      const path = posix.join(dir, name);
      const bytes = await readBridgeFile(bridge, path);
      if (!bytes) continue;
      const text = new TextDecoder().decode(bytes);
      let parsed: Record<string, unknown>;
      try {
        parsed = parseBiomeConfig(text, path);
      } catch (error) {
        throw new BiomePreloadError(error instanceof Error ? error.message : String(error));
      }
      const loaded = await loadExtendedConfig(bridge, dir, parsed, new Set([path]));
      return { path, text, configuration: loaded.configuration, extendsPaths: loaded.files };
    }
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { path: null, text: "", configuration: {}, extendsPaths: [] };
}

async function loadExtendedConfig(
  bridge: FsBridge,
  dir: string,
  configuration: Record<string, unknown>,
  seen: Set<string>,
): Promise<{ configuration: Record<string, unknown>; files: BiomeSnapshotFile[] }> {
  let merged: Record<string, unknown> = {};
  const files: BiomeSnapshotFile[] = [];
  for (const spec of extendSpecs(configuration)) {
    const path = await resolveExtendPath(bridge, dir, spec);
    if (!path) throw new BiomePreloadError(`biome: cannot resolve extends ${spec}`);
    if (seen.has(path)) throw new BiomePreloadError(`biome: circular extends ${path}`);
    seen.add(path);
    const bytes = await readBridgeFile(bridge, path);
    if (!bytes) throw new BiomePreloadError(`biome: cannot read extends ${path}`);
    const text = new TextDecoder().decode(bytes);
    files.push({ path, content: text });
    let parsed: Record<string, unknown>;
    try {
      parsed = parseBiomeConfig(text, path);
    } catch (error) {
      throw new BiomePreloadError(error instanceof Error ? error.message : String(error));
    }
    const nested = await loadExtendedConfig(bridge, posix.dirname(path), parsed, seen);
    files.push(...nested.files);
    merged = mergeBiomeConfig(merged, nested.configuration);
  }
  const own = { ...configuration };
  delete own.extends;
  return { configuration: mergeBiomeConfig(merged, own), files };
}

async function resolveExtendPath(bridge: FsBridge, dir: string, spec: string): Promise<string | null> {
  const candidates: string[] = [];
  if (spec.startsWith(".")) {
    const base = normalizeAbs(posix.join(dir, spec));
    candidates.push(base);
    if (!spec.endsWith(".json") && !spec.endsWith(".jsonc")) {
      candidates.push(`${base}.json`, `${base}.jsonc`);
    }
  } else {
    let current = dir;
    for (;;) {
      candidates.push(posix.join(current, "node_modules", spec));
      candidates.push(posix.join(current, "node_modules", spec, "biome.json"));
      const parent = posix.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  for (const path of candidates) {
    const stated = await bridge.call("stat", { path });
    if (stated.stat?.kind === "file") return path;
  }
  return null;
}

async function loadIgnoreFiles(bridge: FsBridge, cwd: string, targets: string[]): Promise<BiomeSnapshotFile[]> {
  const dirs = new Set<string>([cwd, "/workspace"]);
  for (const target of targets) {
    let dir = posix.dirname(target);
    while (dir && dir !== "/") {
      dirs.add(dir);
      if (dir === cwd || dir === "/workspace") break;
      dir = posix.dirname(dir);
    }
  }
  const files: BiomeSnapshotFile[] = [];
  for (const dir of dirs) {
    const path = posix.join(dir, ".gitignore");
    const bytes = await readBridgeFile(bridge, path);
    if (!bytes) continue;
    files.push({ path, content: new TextDecoder().decode(bytes) });
  }
  return files;
}

function useIgnoreFile(configuration: Record<string, unknown>): boolean {
  const vcs = configuration.vcs;
  return Boolean(vcs && typeof vcs === "object" && !Array.isArray(vcs) && (vcs as { useIgnoreFile?: unknown }).useIgnoreFile === true);
}

const PROTECTED_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);

function hostAllowsPath(
  path: string,
  cwd: string,
  configPath: string | null,
  configuration: Record<string, unknown>,
  ignoreFiles: BiomeSnapshotFile[],
): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (PROTECTED_FILES.has(name)) return false;
  const rel = path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path.replace(/^\/+/, "");
  // Biome resolves files.includes relative to the directory of the loaded config,
  // which may be a parent of cwd.
  const configDir = configPath ? posix.dirname(configPath) : cwd;
  const fromConfig = path === configDir ? "." : path.startsWith(`${configDir}/`) ? path.slice(configDir.length + 1) : rel;
  if (!includesAllow(fromConfig, configuration)) return false;
  if (ignoreFiles.length && gitignored(rel, ignoreFiles)) return false;
  return true;
}

function includesAllow(rel: string, configuration: Record<string, unknown>): boolean {
  const files = configuration.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return true;
  const includes = (files as { includes?: unknown }).includes;
  if (!Array.isArray(includes) || includes.length === 0) return true;
  let allowed = false;
  let sawPositive = false;
  for (const raw of includes) {
    if (typeof raw !== "string" || !raw) continue;
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/^\.\//, "");
    if (!patternMatches(rel, pattern)) continue;
    if (negated) allowed = false;
    else {
      allowed = true;
      sawPositive = true;
    }
  }
  return sawPositive ? allowed : includes.every((item) => typeof item === "string" && item.startsWith("!"));
}

function patternMatches(rel: string, pattern: string): boolean {
  if (matchGlob(rel, pattern)) return true;
  if (!pattern.includes("/")) {
    if (matchGlob(rel, `**/${pattern}`)) return true;
    if (rel === pattern || rel.startsWith(`${pattern}/`) || rel.includes(`/${pattern}/`)) return true;
  }
  if (pattern.endsWith("/**") && (rel === pattern.slice(0, -3) || rel.startsWith(`${pattern.slice(0, -3)}/`))) return true;
  return false;
}

function gitignored(rel: string, ignoreFiles: BiomeSnapshotFile[]): boolean {
  let ignored = false;
  for (const file of ignoreFiles) {
    const base = file.path.endsWith("/.gitignore") ? file.path.slice(0, -"/.gitignore".length) : "";
    const local = base && base !== "/workspace" && rel.startsWith(`${base.slice("/workspace/".length)}/`)
      ? rel.slice(base.slice("/workspace/".length).length + 1)
      : rel;
    if (base && base !== "/workspace" && !rel.startsWith(`${base.slice("/workspace/".length)}/`)) continue;
    for (const raw of file.content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const negated = line.startsWith("!");
      const pattern = (negated ? line.slice(1) : line).replace(/\/$/, "");
      if (!pattern) continue;
      if (patternMatches(local, pattern) || patternMatches(rel, pattern)) ignored = !negated;
    }
  }
  return ignored;
}

export function encodeSnapshotFiles(files: BiomeSnapshotFile[]): Array<{ path: string; dataBase64: string }> {
  return files.map((file) => ({
    path: file.path,
    dataBase64: Buffer.from(file.content).toString("base64"),
  }));
}
