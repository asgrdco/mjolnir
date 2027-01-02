import { Buffer } from "node:buffer";

import { FS_MESSAGE_BYTES } from "./limits.js";
import type { FsBridge, FsResponse } from "./promise-fs.js";

const MUTATIONS = new Set(["write", "append", "mkdir", "rm", "rename", "symlink", "unlink", "chmod", "truncate", "copy"]);

/**
 * Cache full file bytes for the life of one CLI job. Live `read` of a
 * mounted package re-fetches the whole R2 object on every 1 MiB range, so
 * a 53 MiB wasm file would otherwise be downloaded dozens of times.
 */
export function withReadCache(bridge: FsBridge): FsBridge {
  const files = new Map<string, Uint8Array>();
  return {
    async call(op, payload) {
      const path = typeof payload.path === "string" ? payload.path : "";
      if (MUTATIONS.has(op) && path) files.delete(path);
      if (op === "rename" && typeof payload.to === "string") files.delete(payload.to);
      if (op !== "read" || !path) return bridge.call(op, payload);
      let data = files.get(path);
      if (!data) {
        const loaded = await readAll(bridge, path);
        if (!loaded) return bridge.call(op, payload);
        data = loaded;
        files.set(path, data);
      }
      const ranged = payload.offset != null || payload.length != null;
      if (!ranged && data.byteLength > FS_MESSAGE_BYTES) {
        return { error: "ERR_FS_FILE_TOO_LARGE", message: `${path} is ${data.byteLength} bytes; open it and read a range` };
      }
      const offset = Math.max(0, Number(payload.offset ?? 0));
      const length = payload.length == null ? data.byteLength - offset : Math.max(0, Number(payload.length));
      const slice = data.subarray(offset, offset + length);
      return { dataBase64: Buffer.from(slice).toString("base64"), bytesRead: slice.byteLength, size: data.byteLength };
    },
  };
}

async function readAll(bridge: FsBridge, path: string): Promise<Uint8Array | null> {
  const stated = await bridge.call("stat", { path });
  if (stated.error || !stated.stat || stated.stat.kind !== "file") return null;
  const size = stated.stat.size ?? 0;
  if (size > 0 && size <= FS_MESSAGE_BYTES) {
    const message = await bridge.call("read", { path });
    if (message.error) return null;
    return decode(message.dataBase64);
  }
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const limit = size > 0 ? size : Number.POSITIVE_INFINITY;
  while (offset < limit) {
    const length = Math.min(FS_MESSAGE_BYTES, limit - offset);
    const message = await bridge.call("read", { path, offset, length });
    if (message.error) return offset === 0 ? null : concat(chunks);
    const chunk = decode(message.dataBase64);
    chunks.push(chunk);
    offset += chunk.byteLength;
    if (chunk.byteLength === 0 || chunk.byteLength < length) break;
  }
  return concat(chunks);
}

function decode(dataBase64: string | undefined): Uint8Array {
  return new Uint8Array(Buffer.from(dataBase64 ?? "", "base64"));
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

export type { FsResponse };
