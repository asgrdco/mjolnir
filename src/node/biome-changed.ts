import { Buffer } from "node:buffer";

import { matchesAnyGlob, shouldSkipDir } from "./biome-glob.js";
import { normalizeAbs, posix } from "./paths.js";
import type { FsBridge } from "./promise-fs.js";
import { readBridgeFile } from "./tsc-preload.js";

export const BIOME_BASELINE_PATH = "/workspace/.mjolnir/biome-baseline.json";

export interface BiomeBaseline {
  version: 1;
  files: Record<string, string>;
}

export interface ChangedDetectOptions {
  cwd: string;
  globs: readonly string[];
}

/**
 * Walk the workspace and return matching files whose content hash differs
 * from the recorded baseline. A missing baseline treats every matching file
 * as changed. `node_modules` is never walked.
 */
export async function detectChangedBiomeFiles(
  bridge: FsBridge,
  options: ChangedDetectOptions,
): Promise<{ matching: string[]; changed: string[]; hashes: Record<string, string> }> {
  const matching = await listMatchingFiles(bridge, options.cwd, options.globs);
  const hashes: Record<string, string> = {};
  for (const path of matching) {
    const bytes = await readBridgeFile(bridge, path);
    hashes[relativeToWorkspace(path)] = await sha256Hex(bytes ?? new Uint8Array());
  }
  const baseline = await readBaseline(bridge);
  if (!baseline) {
    return { matching, changed: matching, hashes };
  }
  const changed = matching.filter((path) => baseline.files[relativeToWorkspace(path)] !== hashes[relativeToWorkspace(path)]);
  return { matching, changed, hashes };
}

export async function writeBiomeBaseline(bridge: FsBridge, hashes: Record<string, string>): Promise<void> {
  const body = `${JSON.stringify({ version: 1, files: hashes }, null, 2)}\n`;
  await bridge.call("mkdir", { path: "/workspace/.mjolnir", recursive: true });
  await bridge.call("write", {
    path: BIOME_BASELINE_PATH,
    dataBase64: Buffer.from(body).toString("base64"),
  });
}

export async function listMatchingFiles(bridge: FsBridge, cwd: string, globs: readonly string[]): Promise<string[]> {
  const root = normalizeAbs(cwd);
  const found: string[] = [];
  await walk(bridge, root, root, globs, found);
  return found.sort();
}

async function walk(
  bridge: FsBridge,
  root: string,
  dir: string,
  globs: readonly string[],
  found: string[],
): Promise<void> {
  const listed = await bridge.call("readdir", { path: dir });
  if (listed.error) return;
  for (const entry of listed.entries ?? []) {
    if (shouldSkipDir(entry.name)) continue;
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") {
      await walk(bridge, root, child, globs, found);
      continue;
    }
    if (entry.kind !== "file") continue;
    const rel = relativeFrom(root, child);
    if (matchesAnyGlob(rel, globs) || matchesAnyGlob(relativeToWorkspace(child), globs)) found.push(child);
  }
}

async function readBaseline(bridge: FsBridge): Promise<BiomeBaseline | null> {
  const bytes = await readBridgeFile(bridge, BIOME_BASELINE_PATH);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as BiomeBaseline;
    if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function relativeFrom(root: string, path: string): string {
  if (path === root) return ".";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function relativeToWorkspace(path: string): string {
  return path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path.replace(/^\/+/, "");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
