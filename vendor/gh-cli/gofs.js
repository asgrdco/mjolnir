// Node-style `fs` object consumed by Go's js/wasm syscall layer
// (src/syscall/fs_js.go). Callbacks are Node-shaped: (err, value).
// A null error is required; an undefined error makes Go panic.

import { resolvePath } from "./path.js";

const C = {
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 4,
  O_TRUNC: 8,
  O_APPEND: 16,
  O_EXCL: 32,
  O_DIRECTORY: 64,
};

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

function errno(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") return new TextEncoder().encode(value);
  return new Uint8Array();
}

/**
 * @param {object} options
 * @param {ReturnType<import("./memfs.js").createMemoryStore>} options.store
 * @param {Uint8Array} [options.stdin]
 * @param {{cwd: string}} options.cwdState
 */
export function createGoFS({ store, stdin = new Uint8Array(), cwdState }) {
  const stdout = [];
  const stderr = [];
  let nextFd = 3;
  /** @type {Map<number, any>} */
  const fds = new Map();

  function statObject(info) {
    const typeBits = info.isDirectory ? S_IFDIR : S_IFREG;
    const perm = info.isDirectory ? 0o755 : 0o644;
    const mode = typeBits | perm;
    const size = info.size || 0;
    const mtime = info.mtimeMs || Date.now();
    return {
      dev: 1,
      ino: 1,
      mode,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size,
      blksize: 4096,
      blocks: Math.ceil(size / 512),
      atimeMs: mtime,
      mtimeMs: mtime,
      ctimeMs: mtime,
      isDirectory() {
        return !!info.isDirectory;
      },
      isFile() {
        return !!info.isFile;
      },
      isSymbolicLink() {
        return !!info.isSymbolicLink;
      },
    };
  }

  function capture(fd, bytes) {
    const copy = bytes.slice();
    if (fd === 1) stdout.push(copy);
    else if (fd === 2) stderr.push(copy);
  }

  function concat(chunks) {
    const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  const fs = {
    constants: { ...C },
    writeSync(fd, buf) {
      const bytes = toUint8(buf);
      if (fd === 1 || fd === 2) {
        capture(fd, bytes);
        return bytes.byteLength;
      }
      const file = fds.get(fd);
      if (!file || file.isDir) {
        const error = errno("EBADF", "writeSync");
        throw error;
      }
      const data = file.data;
      const pos = file.pos;
      const next = new Uint8Array(Math.max(data.byteLength, pos + bytes.byteLength));
      next.set(data);
      next.set(bytes, pos);
      file.data = next;
      file.pos += bytes.byteLength;
      file.dirty = true;
      return bytes.byteLength;
    },
    async write(fd, buf, offset, length, position, callback) {
      try {
        const bytes = toUint8(buf).subarray(offset, offset + length);
        if (fd === 1 || fd === 2) {
          capture(fd, bytes);
          callback(null, bytes.byteLength);
          return;
        }
        const file = fds.get(fd);
        if (!file || file.isDir) {
          callback(errno("EBADF"));
          return;
        }
        const pos = position == null ? file.pos : position;
        const next = new Uint8Array(Math.max(file.data.byteLength, pos + bytes.byteLength));
        next.set(file.data);
        next.set(bytes, pos);
        file.data = next;
        file.dirty = true;
        if (position == null) file.pos = pos + bytes.byteLength;
        callback(null, bytes.byteLength);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async open(path, flags, mode, callback) {
      try {
        const full = resolvePath(cwdState.cwd, path);
        const write = (flags & (C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND)) !== 0;
        const directory = (flags & C.O_DIRECTORY) !== 0;
        let info;
        try {
          info = await store.stat(full);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          info = null;
        }
        if (!info) {
          if (!(flags & C.O_CREAT) || directory) {
            callback(errno("ENOENT", full));
            return;
          }
          await store.writeFile(full, new Uint8Array());
          info = await store.stat(full);
        } else if ((flags & C.O_CREAT) && (flags & C.O_EXCL)) {
          callback(errno("EEXIST", full));
          return;
        }
        if (directory && !info.isDirectory) {
          callback(errno("ENOTDIR", full));
          return;
        }
        if (!directory && info.isDirectory && write) {
          callback(errno("EISDIR", full));
          return;
        }
        const fd = nextFd++;
        if (info.isDirectory) {
          const entries = await store.readdir(full);
          fds.set(fd, { path: full, isDir: true, entries, pos: 0, dirty: false });
        } else {
          let data = await store.readFile(full);
          if (flags & C.O_TRUNC) data = new Uint8Array();
          const pos = flags & C.O_APPEND ? data.byteLength : 0;
          fds.set(fd, { path: full, isDir: false, data, pos, dirty: (flags & (C.O_TRUNC | C.O_CREAT)) !== 0 && write });
        }
        callback(null, fd);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async close(fd, callback) {
      try {
        if (fd > 2) {
          const file = fds.get(fd);
          if (file && !file.isDir && file.dirty) await store.writeFile(file.path, file.data);
          fds.delete(fd);
        }
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async read(fd, buffer, offset, length, position, callback) {
      try {
        if (fd === 0) {
          const start = position == null ? (fds.get(0)?.pos ?? 0) : position;
          const available = stdin.subarray(start, start + length);
          buffer.set(available, offset);
          if (position == null) {
            const state = fds.get(0) ?? { pos: 0 };
            state.pos = start + available.byteLength;
            fds.set(0, state);
          }
          callback(null, available.byteLength);
          return;
        }
        const file = fds.get(fd);
        if (!file || file.isDir) {
          callback(errno("EBADF"));
          return;
        }
        const start = position == null ? file.pos : position;
        const slice = file.data.subarray(start, start + length);
        buffer.set(slice, offset);
        if (position == null) file.pos = start + slice.byteLength;
        callback(null, slice.byteLength);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async fstat(fd, callback) {
      try {
        if (fd === 0) {
          callback(null, statObject({ isFile: true, size: stdin.byteLength, mtimeMs: Date.now() }));
          return;
        }
        if (fd === 1 || fd === 2) {
          callback(null, statObject({ isFile: true, size: 0, mtimeMs: Date.now() }));
          return;
        }
        const file = fds.get(fd);
        if (!file) {
          callback(errno("EBADF"));
          return;
        }
        if (file.isDir) {
          callback(null, statObject({ isDirectory: true, isFile: false, size: 0, mtimeMs: Date.now() }));
          return;
        }
        callback(null, statObject({ isFile: true, size: file.data.byteLength, mtimeMs: Date.now() }));
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async stat(path, callback) {
      try {
        const info = await store.stat(resolvePath(cwdState.cwd, path));
        callback(null, statObject(info));
      } catch (error) {
        callback(error.code ? error : errno("ENOENT", String(error)));
      }
    },
    async lstat(path, callback) {
      return fs.stat(path, callback);
    },
    async readdir(path, callback) {
      try {
        callback(null, await store.readdir(resolvePath(cwdState.cwd, path)));
      } catch (error) {
        callback(error.code ? error : errno("ENOENT", String(error)));
      }
    },
    async mkdir(path, _perm, callback) {
      try {
        await store.mkdir(resolvePath(cwdState.cwd, path));
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async unlink(path, callback) {
      try {
        await store.unlink(resolvePath(cwdState.cwd, path));
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async rmdir(path, callback) {
      try {
        await store.rmdir(resolvePath(cwdState.cwd, path));
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async rename(from, to, callback) {
      try {
        await store.rename(resolvePath(cwdState.cwd, from), resolvePath(cwdState.cwd, to));
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async truncate(path, length, callback) {
      try {
        const full = resolvePath(cwdState.cwd, path);
        const data = await store.readFile(full);
        const next = new Uint8Array(length);
        next.set(data.subarray(0, length));
        await store.writeFile(full, next);
        callback(null);
      } catch (error) {
        callback(error.code ? error : errno("EIO", String(error)));
      }
    },
    async ftruncate(fd, length, callback) {
      const file = fds.get(fd);
      if (!file || file.isDir) {
        callback(errno("EBADF"));
        return;
      }
      const next = new Uint8Array(length);
      next.set(file.data.subarray(0, length));
      file.data = next;
      file.dirty = true;
      callback(null);
    },
    chmod(_path, _mode, callback) {
      callback(null);
    },
    fchmod(_fd, _mode, callback) {
      callback(null);
    },
    chown(_path, _uid, _gid, callback) {
      callback(null);
    },
    fchown(_fd, _uid, _gid, callback) {
      callback(null);
    },
    lchown(_path, _uid, _gid, callback) {
      callback(null);
    },
    utimes(_path, _atime, _mtime, callback) {
      callback(null);
    },
    fsync(_fd, callback) {
      callback(null);
    },
    readlink(_path, callback) {
      callback(errno("EINVAL"));
    },
    link(_from, _to, callback) {
      callback(errno("ENOSYS"));
    },
    symlink(_target, _path, callback) {
      callback(errno("ENOSYS"));
    },
  };

  return {
    fs,
    stdoutBytes: () => concat(stdout),
    stderrBytes: () => concat(stderr),
    stdoutText: () => new TextDecoder().decode(concat(stdout)),
    stderrText: () => new TextDecoder().decode(concat(stderr)),
  };
}
