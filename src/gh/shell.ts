import type { ShellModuleGroup } from "../types.js";
import { patchedWasmExec } from "./wasm-exec.js";

export interface GhShellOptions {
  /** URL the host fetches. The binary is not bundled. */
  wasmURL: string;
  /** Go `wasm_exec.js` that matches the compiler which produced the wasm. */
  wasmExecSource?: string;
  /**
   * When false, the shell subclass stays (so callers can still add
   * commands) but it does not register `gh`.
   */
  includeGh?: boolean;
  /**
   * When set, `npm`, `npx`, and `node` are registered beside `gh`.
   * `workerCommands` is the router's set, embedded so `npm run` can tell
   * a bin from a command that has to fall through to the container.
   */
  node?: {
    registry: string;
    workerCommands: readonly string[];
    biome?: false | { enabled?: boolean; globs?: string[]; changedOnly?: boolean };
  };
}

/**
 * Module group that registers `gh` on `WorkerShellBackend`.
 *
 * The backend always starts `shell.js`. This group keeps that class as
 * `shell-base.js` and supplies a subclass whose `extraCommands()` appends
 * `gh`. `mjolnir-user-commands.js` is the extension point: replace that
 * module to append more commands without dropping `gh`.
 *
 * The shell command itself does not load wasm. It forwards the invocation
 * to the host, which mints an on-demand Dynamic Worker with
 * `{ wasm: ArrayBuffer }`.
 *
 * Adapted from asgrdco/gh-cli `wasm/computer/src/shell.js`.
 */
export function ghShellModuleGroup(
  coreModules: ShellModuleGroup,
  options: GhShellOptions,
): ShellModuleGroup {
  const shellJs = coreModules["shell.js"]?.js;
  if (!shellJs) {
    throw new Error("mjolnir: core shell.js is missing. Pass SHELL_CORE_MODULES.");
  }
  const includeGh = options.includeGh !== false;
  if (includeGh && !options.wasmURL) {
    throw new Error("mjolnir: gh wasmURL is required");
  }
  if (includeGh) patchedWasmExec(options.wasmExecSource);

  const userHook = `
export function extraCommands() {
  return [];
}
`;

  const nodeImport = options.node ? `import { nodeCommands } from "./node-commands.js";\n` : "";
  const nodeSpread = options.node
    ? `...nodeCommands(this.env, ${JSON.stringify(options.node.workerCommands)}, ${JSON.stringify(options.node.registry)}, ${JSON.stringify(options.node.biome ?? {})}),`
    : "";
  const shell = includeGh
    ? `
import { ShellWorker as BaseShellWorker } from "./shell-base.js";
import { ghCommand } from "./gh-bootstrap.js";
import { extraCommands as userExtra } from "./mjolnir-user-commands.js";
${nodeImport}
export class ShellWorker extends BaseShellWorker {
  extraCommands(ws) {
    const extra = userExtra();
    return [ghCommand(this.env), ${nodeSpread} ...(Array.isArray(extra) ? extra : [])];
  }
}
`
    : `
import { ShellWorker as BaseShellWorker } from "./shell-base.js";
import { extraCommands as userExtra } from "./mjolnir-user-commands.js";
${nodeImport}
export class ShellWorker extends BaseShellWorker {
  extraCommands(ws) {
    const extra = userExtra();
    return [${nodeSpread} ...(Array.isArray(extra) ? extra : [])];
  }
}
`;

  const group: Record<string, { js: string }> = {
    "shell-base.js": { js: shellJs },
    "shell.js": { js: shell },
    "mjolnir-user-commands.js": { js: userHook },
  };

  if (!includeGh) return group;

  return {
    ...group,
    "gh-bootstrap.js": { js: ghBootstrapSource() },
  };
}

function ghBootstrapSource(): string {
  return `
import { RpcTarget } from "cloudflare:workers";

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

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value || "");
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function envRecord(env) {
  if (!env) return {};
  if (env instanceof Map) return Object.fromEntries(env);
  return { ...env };
}

function stdinBytes(stdin) {
  if (stdin == null) return new Uint8Array();
  if (stdin instanceof Uint8Array) return stdin;
  if (typeof stdin === "string") {
    const out = new Uint8Array(stdin.length);
    for (let i = 0; i < stdin.length; i += 1) out[i] = stdin.charCodeAt(i) & 0xff;
    return out;
  }
  return new Uint8Array();
}

class GhBridge extends RpcTarget {
  constructor(fs) {
    super();
    this.fs = fs;
  }

  async call(op, payload) {
    try {
      const fs = this.fs;
      const path = payload.path;
      if (op === "stat") {
        const info = await fs.stat(path);
        const isDirectory = typeof info.isDirectory === "function" ? info.isDirectory() : !!info.isDirectory;
        const isFile = typeof info.isFile === "function" ? info.isFile() : !!info.isFile;
        const isSymbolicLink = typeof info.isSymbolicLink === "function" ? info.isSymbolicLink() : !!info.isSymbolicLink;
        const mtime = info.mtime instanceof Date ? info.mtime.getTime() : info.mtimeMs || Date.now();
        return { stat: { isDirectory, isFile: isFile || !isDirectory, isSymbolicLink, size: info.size || 0, mtimeMs: mtime } };
      }
      if (op === "readdir") {
        const entries = await fs.readdir(path);
        return { entries: entries.map((entry) => (typeof entry === "string" ? entry : entry.name)) };
      }
      if (op === "readFile") {
        let data;
        if (typeof fs.readFileBuffer === "function") data = await fs.readFileBuffer(path);
        else data = await fs.readFile(path);
        const bytes = data instanceof Uint8Array ? data : typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        return { dataBase64: bytesToBase64(bytes) };
      }
      if (op === "writeFile") {
        await fs.writeFile(path, base64ToBytes(payload.dataBase64));
        return { ok: true };
      }
      if (op === "mkdir") {
        await fs.mkdir(path, { recursive: false });
        return { ok: true };
      }
      if (op === "unlink") {
        if (fs.rm) await fs.rm(path, { force: false });
        else await fs.unlink(path);
        return { ok: true };
      }
      if (op === "rmdir") {
        if (fs.rm) await fs.rm(path, { recursive: false });
        else await fs.rmdir(path);
        return { ok: true };
      }
      if (op === "rename") {
        if (fs.mv) await fs.mv(payload.from, payload.to);
        else await fs.rename(payload.from, payload.to);
        return { ok: true };
      }
      return { error: "ENOSYS", message: op };
    } catch (error) {
      try {
        mapMissing(error);
      } catch (mapped) {
        return { error: mapped.code || "EIO", message: mapped.message || String(mapped) };
      }
    }
  }
}

export function ghCommand(env) {
  return {
    name: "gh",
    async execute(args, ctx) {
      if (!env || !env.MJOLNIR || typeof env.MJOLNIR.runGh !== "function") {
        return { stdout: "", stderr: "gh: host router is missing\\n", exitCode: 1 };
      }
      const bridge = ctx?.fs ? new GhBridge(ctx.fs) : undefined;
      const result = await env.MJOLNIR.runGh({
        args,
        cwd: ctx?.cwd || "/",
        env: envRecord(ctx?.env),
        stdinBase64: bytesToBase64(stdinBytes(ctx?.stdin)),
        bridge,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
  };
}
`;
}
