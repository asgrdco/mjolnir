import type { PackageBucket, PackageObject } from "../src/node/r2.js";

export function memoryBucket(): PackageBucket & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const body = (bytes: Uint8Array): PackageObject => ({
    text: async () => new TextDecoder().decode(bytes),
    json: async <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  });
  return {
    objects,
    async get(key) {
      const bytes = objects.get(key);
      return bytes ? body(bytes) : null;
    },
    async put(key, value) {
      if (typeof value === "string") objects.set(key, new TextEncoder().encode(value));
      else if (value instanceof ArrayBuffer) objects.set(key, new Uint8Array(value));
      else objects.set(key, new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
  };
}
