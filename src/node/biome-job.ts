import { Buffer } from "node:buffer";

import type { BiomeRevStore, VfsQuery } from "./biome-changed.js";
import { BiomePreloadError, encodeSnapshotFiles, preloadBiomeSnapshot, recordBiomeRev } from "./biome-preload.js";
import { parseBiomeArgs } from "./biome-cli.js";
import { FS_MESSAGE_BYTES } from "./limits.js";
import { posix } from "./paths.js";
import type { FsBridge, FsResponse } from "./promise-fs.js";
import { withReadCache } from "./read-cache.js";
import { readBridgeFile } from "./tsc-preload.js";
import type { BiomeRunResult } from "./biome-runtime.js";

export interface BiomeJobInput {
  wasmPath: string;
  gluePath: string;
  version: string;
  args: string[];
  cwd: string;
  globs: readonly string[];
  changedOnly: boolean;
  vfs?: VfsQuery;
  revStore?: BiomeRevStore;
}

export interface BiomeJobResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  loadedPaths: string[];
  memoryBytes: number;
  wasmBytes: number;
  /** When set, the shell should run Biome on the container instead. */
  fallback?: string;
}

export interface BiomeWorkerPayload {
  command: string;
  write: boolean;
  unsafe: boolean;
  cwd: string;
  version: string;
  files: Array<{ path: string; dataBase64: string }>;
  targets: string[];
  configuration: Record<string, unknown>;
  configPath: string | null;
  glueSource: string;
  wasm: ArrayBuffer;
}

export type BiomeWorkerRunner = (payload: BiomeWorkerPayload) => Promise<BiomeRunResult>;

/**
 * Resolve the snapshot, read `@biomejs/wasm-bundler` in 1 MiB ranges, run
 * the Dynamic Worker, and write `--write` results back to the workspace.
 */
export async function runBiomeJob(
  bridge: FsBridge,
  input: BiomeJobInput,
  runWorker: BiomeWorkerRunner,
): Promise<BiomeJobResult> {
  bridge = withReadCache(bridge);
  const parsed = parseBiomeArgs(input.args);
  if (!parsed.command) {
    return { stdout: "", stderr: "biome: missing command\n", exitCode: 1, loadedPaths: [], memoryBytes: 0, wasmBytes: 0 };
  }
  if (parsed.command === "version") {
    return {
      stdout: `Version: ${input.version}\n`,
      stderr: "",
      exitCode: 0,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: 0,
    };
  }
  if (parsed.command === "help") {
    return {
      stdout: "Usage: biome <format|lint|check|ci|init> [--write] [--unsafe] [paths]\n",
      stderr: "",
      exitCode: 0,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: 0,
    };
  }
  if (parsed.command === "init") {
    const configJson = `${input.cwd.replace(/\/$/, "")}/biome.json`;
    const configJsonc = `${input.cwd.replace(/\/$/, "")}/biome.jsonc`;
    const existing = (await bridge.call("stat", { path: configJson })).stat || (await bridge.call("stat", { path: configJsonc })).stat;
    if (existing) {
      return {
        stdout: "",
        stderr: "biome.json already exists\n",
        exitCode: 1,
        loadedPaths: [],
        memoryBytes: 0,
        wasmBytes: 0,
      };
    }
    const content = `{
  "$schema": "https://biomejs.dev/schemas/${input.version}/schema.json",
  "vcs": { "enabled": false, "clientKind": "git", "useIgnoreFile": false },
  "files": { "ignoreUnknown": false },
  "formatter": { "enabled": true, "indentStyle": "tab" },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "javascript": { "formatter": { "quoteStyle": "double" } }
}
`;
    const flushed = await flushWrites(bridge, [{ path: configJson, content }]);
    return {
      stdout: flushed.error ? "" : `Created ${configJson}\n`,
      stderr: flushed.error ? `${flushed.error}\n` : "",
      exitCode: flushed.error ? 1 : 0,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: 0,
    };
  }

  const wasm = await readBridgeFile(bridge, input.wasmPath);
  if (!wasm) {
    return {
      stdout: "",
      stderr: `biome: cannot read ${input.wasmPath}\n`,
      exitCode: 1,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: 0,
      fallback: `cannot read ${input.wasmPath}`,
    };
  }
  const glue = await readBridgeFile(bridge, input.gluePath);
  if (!glue) {
    return {
      stdout: "",
      stderr: `biome: cannot read ${input.gluePath}\n`,
      exitCode: 1,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: wasm.byteLength,
      fallback: `cannot read ${input.gluePath}`,
    };
  }

  let snapshot;
  try {
    snapshot = await preloadBiomeSnapshot(bridge, {
      cwd: input.cwd,
      args: input.args,
      globs: input.globs,
      changedOnly: input.changedOnly,
      vfs: input.vfs,
      revStore: input.revStore,
    });
  } catch (error) {
    if (error instanceof BiomePreloadError && error.fallback) {
      return {
        stdout: "",
        stderr: `${error.message}\n`,
        exitCode: 1,
        loadedPaths: [],
        memoryBytes: 0,
        wasmBytes: wasm.byteLength,
        fallback: error.message,
      };
    }
    return {
      stdout: "",
      stderr: `${error instanceof Error ? error.message : error}\n`,
      exitCode: 1,
      loadedPaths: [],
      memoryBytes: 0,
      wasmBytes: wasm.byteLength,
    };
  }
  const result = await runWorker({
    command: parsed.command,
    write: parsed.write,
    unsafe: parsed.unsafe,
    cwd: input.cwd,
    version: input.version,
    files: encodeSnapshotFiles(snapshot.files),
    targets: snapshot.targets,
    configuration: snapshot.configuration,
    configPath: snapshot.configPath,
    glueSource: new TextDecoder().decode(glue),
    wasm: copyArrayBuffer(wasm),
  });
  const flushed = await flushWrites(bridge, result.writes);
  const exitCode = flushed.error ? result.exitCode || 1 : result.exitCode;
  if (parsed.paths.length === 0 && snapshot.nextRev != null && input.revStore && exitCode === 0) {
    await recordBiomeRev(input.revStore, snapshot.nextRev, { cwd: input.cwd, globs: input.globs });
  }
  return {
    stdout: result.stdout,
    stderr: flushed.error ? `${result.stderr}${flushed.error}\n` : result.stderr,
    exitCode,
    loadedPaths: snapshot.loadedPaths,
    memoryBytes: result.memoryBytes,
    wasmBytes: wasm.byteLength,
  };
}

async function flushWrites(
  bridge: FsBridge,
  writes: Array<{ path: string; content: string }>,
): Promise<{ error?: string }> {
  for (const write of writes) {
    if (write.path === "/workspace/node_modules" || write.path.startsWith("/workspace/node_modules/")) {
      return { error: `biome: EROFS: read-only file system, write '${write.path}'` };
    }
    const parent = posix.dirname(write.path);
    await bridge.call("mkdir", { path: parent, recursive: true });
    const bytes = new TextEncoder().encode(write.content);
    if (bytes.byteLength <= FS_MESSAGE_BYTES) {
      const result = await bridge.call("write", {
        path: write.path,
        dataBase64: Buffer.from(bytes).toString("base64"),
      });
      if (result.error) return { error: formatFsError(result, write.path) };
      continue;
    }
    const first = bytes.subarray(0, FS_MESSAGE_BYTES);
    const result = await bridge.call("write", {
      path: write.path,
      dataBase64: Buffer.from(first).toString("base64"),
    });
    if (result.error) return { error: formatFsError(result, write.path) };
    let offset = first.byteLength;
    while (offset < bytes.byteLength) {
      const slice = bytes.subarray(offset, offset + FS_MESSAGE_BYTES);
      const appended = await bridge.call("append", {
        path: write.path,
        dataBase64: Buffer.from(slice).toString("base64"),
      });
      if (appended.error) return { error: formatFsError(appended, write.path) };
      offset += slice.byteLength;
    }
  }
  return {};
}

function formatFsError(result: FsResponse, path: string): string {
  return `biome: ${result.error}: ${result.message ?? path}`;
}

function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
