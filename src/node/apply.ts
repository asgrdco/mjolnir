import type { HostFs } from "./host-fs.js";
import type { FsOp } from "./memory-fs.js";
import { posix } from "./paths.js";

export interface SerializedOp {
  op: FsOp["op"];
  path?: string;
  from?: string;
  to?: string;
  dataBase64?: string;
  mode?: number;
  mtimeMs?: number;
  target?: string;
}

export function serializeOps(ops: readonly FsOp[]): SerializedOp[] {
  return ops.map((op) => {
    if (op.op === "write") {
      return { op: op.op, path: op.path, dataBase64: Buffer.from(op.data).toString("base64"), mode: op.mode, mtimeMs: op.mtimeMs };
    }
    return { ...op };
  });
}

/** Replay a node script's journal onto the workspace filesystem. */
export async function applyOps(fs: HostFs, ops: readonly SerializedOp[]): Promise<void> {
  for (const op of ops) {
    if (op.op === "mkdir" && op.path) {
      await fs.mkdir(op.path, { recursive: true });
      continue;
    }
    if (op.op === "write" && op.path) {
      await fs.mkdir(posix.dirname(op.path), { recursive: true });
      const data = Buffer.from(op.dataBase64 ?? "", "base64");
      await fs.writeFile(op.path, new Uint8Array(data));
      if (op.mode && fs.chmod) await fs.chmod(op.path, op.mode);
      if (op.mtimeMs && fs.utimes) await fs.utimes(op.path, new Date(op.mtimeMs), new Date(op.mtimeMs));
      continue;
    }
    if (op.op === "unlink" && op.path) {
      if (await fs.exists(op.path)) await fs.rm(op.path, { force: true });
      continue;
    }
    if (op.op === "rmdir" && op.path) {
      if (await fs.exists(op.path)) await fs.rm(op.path, { force: true });
      continue;
    }
    if (op.op === "rename" && op.from && op.to) {
      await fs.mkdir(posix.dirname(op.to), { recursive: true });
      await fs.mv(op.from, op.to);
      continue;
    }
    if (op.op === "symlink" && op.path && op.target && fs.symlink) {
      await fs.mkdir(posix.dirname(op.path), { recursive: true });
      if (await fs.exists(op.path)) await fs.rm(op.path, { force: true });
      await fs.symlink(op.target, op.path);
      continue;
    }
    if (op.op === "chmod" && op.path && op.mode && fs.chmod) {
      await fs.chmod(op.path, op.mode);
      continue;
    }
    if (op.op === "utimes" && op.path && op.mtimeMs && fs.utimes) {
      await fs.utimes(op.path, new Date(op.mtimeMs), new Date(op.mtimeMs));
    }
  }
}
