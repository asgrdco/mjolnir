import { Buffer } from "node:buffer";

import {
  detectChangedBiomeFiles,
  listMatchingFiles,
  writeBiomeRev,
  type BiomeRevStore,
  type VfsQuery,
} from "./biome-changed.js";
import { parseBiomeArgs } from "./biome-cli.js";
import { parseJsonc } from "./biome-jsonc.js";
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
}

export interface PreloadBiomeOptions {
  cwd: string;
  args: readonly string[];
  globs: readonly string[];
  changedOnly: boolean;
  vfs?: VfsQuery;
  revStore?: BiomeRevStore;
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
  const targets = resolved.targets;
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
  for (const path of targets) {
    if (loaded.has(path)) continue;
    const bytes = await readBridgeFile(bridge, path);
    if (!bytes) continue;
    files.push({ path, content: new TextDecoder().decode(bytes) });
    loaded.add(path);
  }
  return {
    files,
    configPath: config.path,
    configuration: config.configuration,
    targets,
    loadedPaths: [...loaded],
    nextRev: resolved.nextRev,
  };
}

export async function recordBiomeRev(store: BiomeRevStore, rev: number): Promise<void> {
  await writeBiomeRev(store, rev);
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
      if (stated.stat?.kind === "dir") {
        const nested = await listMatchingFiles(bridge, full, options.globs);
        out.push(...nested);
      } else if (stated.stat?.kind === "file") {
        // Explicit file arguments load that file only. Do not walk siblings.
        out.push(full);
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
      let configuration: Record<string, unknown> = {};
      try {
        const parsed = parseJsonc(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          configuration = parsed as Record<string, unknown>;
        }
      } catch {
        configuration = {};
      }
      const extendsPaths = await loadExtends(bridge, dir, configuration);
      return { path, text, configuration, extendsPaths };
    }
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { path: null, text: "", configuration: {}, extendsPaths: [] };
}

async function loadExtends(
  bridge: FsBridge,
  dir: string,
  configuration: Record<string, unknown>,
): Promise<BiomeSnapshotFile[]> {
  const ext = configuration.extends;
  const specs = Array.isArray(ext) ? ext : typeof ext === "string" ? [ext] : [];
  const files: BiomeSnapshotFile[] = [];
  for (const spec of specs) {
    if (typeof spec !== "string" || spec === "//" || !spec.startsWith(".")) continue;
    const path = normalizeAbs(posix.join(dir, spec.endsWith(".json") || spec.endsWith(".jsonc") ? spec : `${spec}.json`));
    const bytes = await readBridgeFile(bridge, path);
    if (!bytes) continue;
    files.push({ path, content: new TextDecoder().decode(bytes) });
  }
  return files;
}

export function encodeSnapshotFiles(files: BiomeSnapshotFile[]): Array<{ path: string; dataBase64: string }> {
  return files.map((file) => ({
    path: file.path,
    dataBase64: Buffer.from(file.content).toString("base64"),
  }));
}
