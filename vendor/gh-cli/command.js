// just-bash custom command. The ctx shape is structural so this file does not
// import just-bash: WorkerShellBackend and Bash both pass fs, cwd, env, stdin.

import { runGh } from "./run.js";

function asBytes(stdin) {
  if (stdin == null) return new Uint8Array();
  if (stdin instanceof Uint8Array) return stdin;
  if (typeof stdin === "string") {
    const out = new Uint8Array(stdin.length);
    for (let i = 0; i < stdin.length; i += 1) out[i] = stdin.charCodeAt(i) & 0xff;
    return out;
  }
  return new Uint8Array();
}

function mapMissing(error) {
  if (error && error.code) throw error;
  const message = String(error && error.message ? error.message : error);
  const wrapped = new Error(message);
  if (/ENOENT|not found|no such file/i.test(message)) wrapped.code = "ENOENT";
  else if (/EEXIST|already exists/i.test(message)) wrapped.code = "EEXIST";
  else if (/ENOTDIR/i.test(message)) wrapped.code = "ENOTDIR";
  else if (/EISDIR|is a directory/i.test(message)) wrapped.code = "EISDIR";
  else if (/ENOTEMPTY/i.test(message)) wrapped.code = "ENOTEMPTY";
  else wrapped.code = "EIO";
  throw wrapped;
}

/**
 * Adapt a just-bash IFileSystem (async, absolute paths) to the store runGh uses.
 * Missing files reject with error.code "ENOENT".
 */
export function storeFromJustBash(fs) {
  async function stat(path) {
    try {
      const info = await fs.stat(path);
      const isDirectory = typeof info.isDirectory === "function" ? info.isDirectory() : !!info.isDirectory;
      const isFile = typeof info.isFile === "function" ? info.isFile() : !!info.isFile;
      const isSymbolicLink = typeof info.isSymbolicLink === "function" ? info.isSymbolicLink() : !!info.isSymbolicLink;
      const mtime = info.mtime instanceof Date ? info.mtime.getTime() : info.mtimeMs || Date.now();
      return { isDirectory, isFile: isFile || !isDirectory, isSymbolicLink, size: info.size || 0, mtimeMs: mtime };
    } catch (error) {
      mapMissing(error);
    }
  }

  return {
    stat,
    async readdir(path) {
      try {
        const entries = await fs.readdir(path);
        return entries.map((entry) => (typeof entry === "string" ? entry : entry.name));
      } catch (error) {
        mapMissing(error);
      }
    },
    async readFile(path) {
      try {
        if (typeof fs.readFileBuffer === "function") return await fs.readFileBuffer(path);
        const data = await fs.readFile(path);
        if (data instanceof Uint8Array) return data;
        if (typeof data === "string") return new TextEncoder().encode(data);
        return new Uint8Array(data);
      } catch (error) {
        mapMissing(error);
      }
    },
    async writeFile(path, data) {
      try {
        await fs.writeFile(path, data);
      } catch (error) {
        mapMissing(error);
      }
    },
    async mkdir(path) {
      try {
        await fs.mkdir(path, { recursive: false });
      } catch (error) {
        mapMissing(error);
      }
    },
    async unlink(path) {
      try {
        if (fs.rm) await fs.rm(path, { force: false });
        else await fs.unlink(path);
      } catch (error) {
        mapMissing(error);
      }
    },
    async rmdir(path) {
      try {
        if (fs.rm) await fs.rm(path, { recursive: false });
        else await fs.rmdir(path);
      } catch (error) {
        mapMissing(error);
      }
    },
    async rename(from, to) {
      try {
        if (fs.mv) await fs.mv(from, to);
        else await fs.rename(from, to);
      } catch (error) {
        mapMissing(error);
      }
    },
  };
}

/**
 * @param {object} options
 * @param {WebAssembly.Module | Uint8Array | ArrayBuffer} options.wasm
 * @param {string} [options.wasmExecSource] classic wasm_exec.js source, installed once
 * @param {typeof fetch} [options.fetch]
 */
export function defineGhCommand(options) {
  return {
    name: "gh",
    async execute(args, ctx) {
      const result = await runGh({
        args,
        env: ctx?.env,
        cwd: ctx?.cwd || "/",
        stdin: asBytes(ctx?.stdin),
        store: ctx?.fs ? storeFromJustBash(ctx.fs) : undefined,
        fetch: options.fetch,
        wasm: options.wasm,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
  };
}
