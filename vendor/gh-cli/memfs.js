// In-memory file tree used when gh is not attached to a just-bash filesystem.
// Paths are absolute. Missing parents are an error; Go's MkdirAll creates
// one directory at a time.

import { parentPath, resolvePath } from "./path.js";

function errno(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

export function createMemoryStore() {
  /** @type {Map<string, {type: "file"|"dir", data?: Uint8Array, mtimeMs: number}>} */
  const nodes = new Map();
  nodes.set("/", { type: "dir", mtimeMs: Date.now() });

  function node(path) {
    return nodes.get(resolvePath("/", path)) ?? null;
  }

  return {
    stat(path) {
      const found = node(path);
      if (!found) throw errno("ENOENT", path);
      return {
        isDirectory: found.type === "dir",
        isFile: found.type === "file",
        isSymbolicLink: false,
        size: found.data ? found.data.byteLength : 0,
        mtimeMs: found.mtimeMs,
      };
    },
    readdir(path) {
      const dir = resolvePath("/", path);
      const found = nodes.get(dir);
      if (!found) throw errno("ENOENT", path);
      if (found.type !== "dir") throw errno("ENOTDIR", path);
      const prefix = dir === "/" ? "/" : `${dir}/`;
      const names = [];
      for (const key of nodes.keys()) {
        if (!key.startsWith(prefix) || key === dir) continue;
        const rest = key.slice(prefix.length);
        if (!rest.includes("/")) names.push(rest);
      }
      return names;
    },
    readFile(path) {
      const found = node(path);
      if (!found) throw errno("ENOENT", path);
      if (found.type !== "file") throw errno("EISDIR", path);
      return found.data ?? new Uint8Array();
    },
    writeFile(path, data) {
      const full = resolvePath("/", path);
      const parent = parentPath(full);
      const parentNode = nodes.get(parent);
      if (!parentNode) throw errno("ENOENT", parent);
      if (parentNode.type !== "dir") throw errno("ENOTDIR", parent);
      const existing = nodes.get(full);
      if (existing?.type === "dir") throw errno("EISDIR", path);
      nodes.set(full, { type: "file", data: data.slice(), mtimeMs: Date.now() });
    },
    mkdir(path) {
      const full = resolvePath("/", path);
      if (nodes.has(full)) throw errno("EEXIST", path);
      const parent = parentPath(full);
      const parentNode = nodes.get(parent);
      if (!parentNode) throw errno("ENOENT", parent);
      if (parentNode.type !== "dir") throw errno("ENOTDIR", parent);
      nodes.set(full, { type: "dir", mtimeMs: Date.now() });
    },
    unlink(path) {
      const full = resolvePath("/", path);
      const found = nodes.get(full);
      if (!found) throw errno("ENOENT", path);
      if (found.type === "dir") throw errno("EISDIR", path);
      nodes.delete(full);
    },
    rmdir(path) {
      const full = resolvePath("/", path);
      if (full === "/") throw errno("EBUSY", path);
      const found = nodes.get(full);
      if (!found) throw errno("ENOENT", path);
      if (found.type !== "dir") throw errno("ENOTDIR", path);
      const prefix = `${full}/`;
      for (const key of nodes.keys()) {
        if (key.startsWith(prefix)) throw errno("ENOTEMPTY", path);
      }
      nodes.delete(full);
    },
    rename(from, to) {
      const src = resolvePath("/", from);
      const dst = resolvePath("/", to);
      const found = nodes.get(src);
      if (!found) throw errno("ENOENT", from);
      const parent = parentPath(dst);
      if (!nodes.get(parent) || nodes.get(parent).type !== "dir") throw errno("ENOENT", to);
      if (nodes.has(dst)) throw errno("EEXIST", to);
      const moved = [];
      for (const [key, value] of nodes) {
        if (key === src || key.startsWith(`${src}/`)) moved.push([key, value]);
      }
      for (const [key] of moved) nodes.delete(key);
      for (const [key, value] of moved) {
        nodes.set(dst + key.slice(src.length), value);
      }
    },
  };
}
