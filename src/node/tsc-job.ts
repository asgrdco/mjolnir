import { Buffer } from "node:buffer";

import { FS_MESSAGE_BYTES } from "./limits.js";
import { posix } from "./paths.js";
import type { FsBridge, FsResponse } from "./promise-fs.js";
import { fillTscMisses, preloadTscSnapshot, readBridgeFile } from "./tsc-preload.js";
import type { TscRunResult } from "./tsc-runtime.js";
import type { SyncFsChange, TscSnapshot } from "./sync-fs.js";

export const TSC_MISS_ROUNDS = 3;

export interface TscJobInput {
  compilerPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface TscJobResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  rounds: number;
  misses: string[];
  writes: number;
}

export type TscCompilerRunner = (input: {
  compilerPath: string;
  compilerSource: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  snapshot: TscSnapshot;
}) => Promise<TscRunResult>;

/**
 * Preload, run, fill misses, and flush. The compiler itself is injected so
 * unit tests can run it in-process and the host can run it in a Dynamic Worker.
 */
export async function runTscJob(
  bridge: FsBridge,
  input: TscJobInput,
  runCompiler: TscCompilerRunner,
): Promise<TscJobResult> {
  const compilerBytes = await readBridgeFile(bridge, input.compilerPath);
  if (!compilerBytes) {
    return { stdout: "", stderr: `tsc: cannot read ${input.compilerPath}\n`, exitCode: 1, rounds: 0, misses: [], writes: 0 };
  }
  const compilerSource = new TextDecoder().decode(compilerBytes);
  const snapshot = await preloadTscSnapshot(bridge, {
    cwd: input.cwd,
    args: input.args,
    env: input.env,
    compilerPath: input.compilerPath,
  });

  let last: TscRunResult | undefined;
  let rounds = 0;
  for (let round = 0; round < TSC_MISS_ROUNDS; round += 1) {
    rounds = round + 1;
    last = await runCompiler({
      compilerPath: input.compilerPath,
      compilerSource,
      args: input.args,
      cwd: input.cwd,
      env: input.env,
      snapshot,
    });
    const pending = last.misses.filter((path) => {
      const node = snapshot.nodes[path];
      return !node || (node.kind === "file" && node.unloaded);
    });
    if (!pending.length) break;
    const added = await fillTscMisses(bridge, snapshot, pending);
    if (!added) break;
  }

  const flushed = await flushChanges(bridge, last?.changes ?? [], snapshot);
  if (flushed.error) {
    return {
      stdout: last?.stdout ?? "",
      stderr: `${last?.stderr ?? ""}${flushed.error}\n`,
      exitCode: last?.exitCode || 1,
      rounds,
      misses: last?.misses ?? [],
      writes: flushed.writes,
    };
  }
  return {
    stdout: last?.stdout ?? "",
    stderr: last?.stderr ?? "",
    exitCode: last?.exitCode ?? 1,
    rounds,
    misses: last?.misses ?? [],
    writes: flushed.writes,
  };
}

async function flushChanges(
  bridge: FsBridge,
  changes: SyncFsChange[],
  snapshot: TscSnapshot,
): Promise<{ writes: number; error?: string }> {
  const latest = new Map<string, SyncFsChange>();
  for (const change of changes) latest.set(`${change.kind}:${change.path}`, change);
  let writes = 0;
  for (const change of latest.values()) {
    if (isReadonly(snapshot, change.path)) {
      return { writes, error: `tsc: EROFS: read-only file system, write '${change.path}'` };
    }
    if (change.kind === "mkdir") {
      const result = await bridge.call("mkdir", { path: change.path, recursive: true });
      if (result.error && result.error !== "EEXIST") return { writes, error: formatFsError(result, change.path) };
      continue;
    }
    if (change.kind === "unlink") {
      const result = await bridge.call("unlink", { path: change.path });
      if (result.error && result.error !== "ENOENT") return { writes, error: formatFsError(result, change.path) };
      continue;
    }
    if (change.kind === "utimes") {
      continue;
    }
    if (change.kind === "write") {
      const parent = posix.dirname(change.path);
      await bridge.call("mkdir", { path: parent, recursive: true });
      const data = change.dataBase64 ?? "";
      const bytes = Buffer.from(data, "base64");
      if (bytes.byteLength <= FS_MESSAGE_BYTES) {
        const result = await bridge.call("write", { path: change.path, dataBase64: data });
        if (result.error) return { writes, error: formatFsError(result, change.path) };
      } else {
        const first = bytes.subarray(0, FS_MESSAGE_BYTES);
        const result = await bridge.call("write", { path: change.path, dataBase64: Buffer.from(first).toString("base64") });
        if (result.error) return { writes, error: formatFsError(result, change.path) };
        let offset = first.byteLength;
        while (offset < bytes.byteLength) {
          const slice = bytes.subarray(offset, offset + FS_MESSAGE_BYTES);
          const appended = await bridge.call("append", { path: change.path, dataBase64: Buffer.from(slice).toString("base64") });
          if (appended.error) return { writes, error: formatFsError(appended, change.path) };
          offset += slice.byteLength;
        }
      }
      writes += 1;
    }
  }
  return { writes };
}

function isReadonly(snapshot: TscSnapshot, path: string): boolean {
  return snapshot.readonlyPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function formatFsError(result: FsResponse, path: string): string {
  return `tsc: ${result.error}: ${result.message ?? path}`;
}
