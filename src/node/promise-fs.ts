import { FS_MESSAGE_BYTES } from "./limits.js";
import { posix } from "./paths.js";

export interface FsResponse {
  error?: string;
  message?: string;
  dataBase64?: string;
  bytesRead?: number;
  size?: number;
  text?: string;
  stat?: { kind: "file" | "dir" | "symlink"; mode: number; size: number; mtimeMs: number };
  entries?: Array<{ name: string; kind: "file" | "dir" | "symlink" }>;
  target?: string;
  ok?: boolean;
}

export interface FsBridge {
  call(op: string, payload: Record<string, unknown>): Promise<FsResponse>;
}

interface Stat {
  size: number;
  mode: number;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * `fs/promises` over a live bridge. Each call hits the workspace.
 * A file larger than one message is read through `open` and `FileHandle.read`.
 */
export function createPromiseFs(bridge: FsBridge, cwd: () => string) {
  function resolve(path: string | URL): string {
    const text = typeof path === "string" ? path : path.pathname;
    if (text.startsWith("/")) return posix.normalize(text);
    return posix.normalize(posix.join(cwd(), text));
  }

  async function io(op: string, payload: Record<string, unknown>): Promise<FsResponse> {
    const message = await bridge.call(op, payload);
    if (message.error) {
      const error = new Error(message.message || message.error) as Error & { code: string };
      error.code = message.error;
      throw error;
    }
    return message;
  }

  function statOf(raw: NonNullable<FsResponse["stat"]>): Stat {
    return {
      size: raw.size,
      mode: raw.mode,
      mtimeMs: raw.mtimeMs,
      isFile: () => raw.kind === "file",
      isDirectory: () => raw.kind === "dir",
      isSymbolicLink: () => raw.kind === "symlink",
    };
  }

  function bytesOf(data: string | Uint8Array): Uint8Array {
    if (typeof data === "string") return new TextEncoder().encode(data);
    return data;
  }

  function decode(dataBase64: string | undefined): Uint8Array {
    const binary = atob(dataBase64 ?? "");
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  }

  function encode(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] ?? 0);
    return btoa(binary);
  }

  const promises = {
    constants: { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 },
    async readFile(path: string, options?: string | { encoding?: string }) {
      const encoding = typeof options === "string" ? options : options?.encoding;
      const full = resolve(path);
      const stated = await io("stat", { path: full });
      const size = stated.stat?.size ?? 0;
      if (size > FS_MESSAGE_BYTES) {
        const handle = await promises.open(full, "r");
        try {
          const chunks: Uint8Array[] = [];
          let offset = 0;
          while (offset < size) {
            const length = Math.min(FS_MESSAGE_BYTES, size - offset);
            const message = await io("read", { path: full, offset, length });
            const chunk = decode(message.dataBase64);
            chunks.push(chunk);
            offset += chunk.byteLength;
            if (chunk.byteLength === 0) break;
          }
          const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          const bytes = new Uint8Array(total);
          let at = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.byteLength;
          }
          if (encoding === "utf8" || encoding === "utf-8") return new TextDecoder().decode(bytes);
          return bytes;
        } finally {
          await handle.close();
        }
      }
      const message = await io("read", { path: full });
      const bytes = decode(message.dataBase64);
      if (encoding === "utf8" || encoding === "utf-8") return new TextDecoder().decode(bytes);
      return bytes;
    },
    async writeFile(path: string, data: string | Uint8Array) {
      await io("write", { path: resolve(path), dataBase64: encode(bytesOf(data)) });
    },
    async appendFile(path: string, data: string | Uint8Array) {
      await io("append", { path: resolve(path), dataBase64: encode(bytesOf(data)) });
    },
    async mkdir(path: string, options?: { recursive?: boolean }) {
      await io("mkdir", { path: resolve(path), recursive: options?.recursive === true });
    },
    async rm(path: string, options?: { recursive?: boolean; force?: boolean }) {
      await io("rm", { path: resolve(path), recursive: options?.recursive === true, force: options?.force === true });
    },
    async rmdir(path: string) {
      await io("rm", { path: resolve(path), recursive: false, force: false });
    },
    async unlink(path: string) {
      await io("unlink", { path: resolve(path) });
    },
    async rename(from: string, to: string) {
      await io("rename", { path: resolve(from), to: resolve(to) });
    },
    async copyFile(from: string, to: string) {
      await io("copy", { path: resolve(from), to: resolve(to) });
    },
    async readdir(path: string, options?: { withFileTypes?: boolean }) {
      const message = await io("readdir", { path: resolve(path) });
      const entries = message.entries ?? [];
      if (!options?.withFileTypes) return entries.map((entry) => entry.name);
      return entries.map((entry) => ({
        name: entry.name,
        isFile: () => entry.kind === "file",
        isDirectory: () => entry.kind === "dir",
        isSymbolicLink: () => entry.kind === "symlink",
      }));
    },
    async stat(path: string) {
      return statOf((await io("stat", { path: resolve(path) })).stat!);
    },
    async lstat(path: string) {
      return statOf((await io("lstat", { path: resolve(path) })).stat!);
    },
    async access(path: string, mode = 0) {
      await io("access", { path: resolve(path), mode });
    },
    async readlink(path: string) {
      return (await io("readlink", { path: resolve(path) })).target ?? "";
    },
    async symlink(target: string, path: string) {
      await io("symlink", { path: resolve(path), target });
    },
    async chmod(path: string, mode: number) {
      await io("chmod", { path: resolve(path), mode });
    },
    async realpath(path: string) {
      return (await io("realpath", { path: resolve(path) })).text ?? "";
    },
    async open(path: string, flags: string | number = "r") {
      const full = resolve(path);
      const text = typeof flags === "string" ? flags : "r";
      if (text.includes("w")) {
        await io("write", { path: full, dataBase64: "" });
      } else {
        await io("stat", { path: full });
      }
      let offset = 0;
      let closed = false;
      return {
        async stat() {
          return promises.stat(full);
        },
        async read(buffer: Uint8Array, bufferOffset = 0, length = buffer.byteLength - bufferOffset, position: number | null = null) {
          if (closed) throw Object.assign(new Error("file closed"), { code: "EBADF" });
          const at = position == null || position < 0 ? offset : position;
          const message = await io("read", { path: full, offset: at, length });
          const bytes = decode(message.dataBase64);
          buffer.set(bytes.subarray(0, length), bufferOffset);
          if (position == null || position < 0) offset = at + bytes.byteLength;
          return { bytesRead: bytes.byteLength, buffer };
        },
        async write(buffer: Uint8Array, bufferOffset = 0, length = buffer.byteLength - bufferOffset, position: number | null = null) {
          const slice = buffer.subarray(bufferOffset, bufferOffset + length);
          if (position == null) {
            await io("append", { path: full, dataBase64: encode(slice) });
          } else {
            const current = decode((await io("read", { path: full, offset: 0, length: FS_MESSAGE_BYTES * 16 })).dataBase64);
            const next = new Uint8Array(Math.max(current.byteLength, position + slice.byteLength));
            next.set(current);
            next.set(slice, position);
            await io("write", { path: full, dataBase64: encode(next) });
          }
          return { bytesWritten: slice.byteLength, buffer };
        },
        async close() {
          closed = true;
        },
      };
    },
  };

  const fs = new Proxy(
    { promises, constants: promises.constants },
    {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const error = new Error(`fs.${String(prop)} is synchronous. This worker only implements fs/promises.`) as Error & { code: string };
        error.code = "ENOSYS";
        throw error;
      },
    },
  );

  return { fs, promises };
}
