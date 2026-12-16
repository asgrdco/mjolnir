// Run one gh invocation inside the official Go wasm runtime.
// Each call instantiates a fresh module: a Go main can only exit once.
// Calls are serialized because the runtime reads process, fs, and path from
// the global object.

import { createGoFS } from "./gofs.js";
import { createMemoryStore } from "./memfs.js";
import { resolvePath } from "./path.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let queue = Promise.resolve();
let compiledKey = "";
/** @type {WebAssembly.Module | null} */
let compiledModule = null;
let wasmExecLoaded = false;

const ENV_KEEP = [
  "HOME",
  "USER",
  "LOGNAME",
  "TERM",
  "PWD",
  "TMPDIR",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GH_PROMPT_DISABLED",
  "GH_NO_UPDATE_NOTIFIER",
  "GH_DEBUG",
  "GITHUB_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "NO_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "no_proxy",
];

// Go's wasm ABI allows 8 KiB for argv and env combined, starting at address 4096.
const ARG_ENV_BUDGET = 8192;

/**
 * @param {string} source wasm_exec.js contents. Loaded once, as a classic script.
 */
export function installWasmExec(source) {
  if (wasmExecLoaded || typeof globalThis.Go === "function") {
    wasmExecLoaded = true;
    return;
  }
  const patched = source.replace(
    "fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));",
    "globalThis.fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));",
  );
  // Indirect eval runs the classic script against the global object.
  // Workers disallow eval, so production bundles import the patched file
  // instead of calling this. The Node harness uses it.
  (0, eval)(patched);
  if (typeof globalThis.Go !== "function") {
    throw new Error("wasm_exec.js did not define globalThis.Go");
  }
  wasmExecLoaded = true;
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = value.charCodeAt(i) & 0xff;
    return out;
  }
  return new Uint8Array();
}

function envRecord(env) {
  const source = env instanceof Map ? Object.fromEntries(env) : { ...env };
  const selected = {};
  for (const key of ENV_KEEP) {
    if (source[key] != null && source[key] !== "") selected[key] = String(source[key]);
  }
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("GH_") || key.startsWith("GITHUB_")) selected[key] = String(value);
  }
  return selected;
}

function fitArgsAndEnv(args, env) {
  const argv = ["gh", ...args.map(String)];
  const kept = envRecord(env);
  const size = () => {
    let n = 0;
    for (const arg of argv) n += textEncoder.encode(arg).byteLength + 1;
    for (const [key, value] of Object.entries(kept)) {
      n += textEncoder.encode(`${key}=${value}`).byteLength + 1;
    }
    // Pointer table: one 8-byte slot per string, plus two terminators.
    n += (argv.length + Object.keys(kept).length + 2) * 8;
    return n;
  };
  if (size() > ARG_ENV_BUDGET) {
    throw new Error(
      `gh wasm argv/env is ${size()} bytes; the Go runtime allows ${ARG_ENV_BUDGET}. Drop unused GH_* variables.`,
    );
  }
  return { argv, env: kept };
}

async function moduleFor(wasm) {
  if (wasm instanceof WebAssembly.Module) return wasm;
  const bytes = wasm instanceof ArrayBuffer ? new Uint8Array(wasm) : wasm;
  const key = `${bytes.byteLength}:${bytes[0]}:${bytes[bytes.byteLength - 1]}`;
  if (compiledModule && compiledKey === key) return compiledModule;
  compiledModule = await WebAssembly.compile(bytes);
  compiledKey = key;
  return compiledModule;
}

function installHost({ cwd }) {
  const cwdState = { cwd: resolvePath("/", cwd || "/") };
  const previous = {
    fs: globalThis.fs,
    process: globalThis.process,
    path: globalThis.path,
  };
  globalThis.path = {
    resolve(...parts) {
      return resolvePath(cwdState.cwd, ...parts);
    },
  };
  const real = previous.process;
  const cwdFn = () => cwdState.cwd;
  const chdirFn = (next) => {
    cwdState.cwd = resolvePath(cwdState.cwd, String(next));
  };
  if (real && typeof real === "object") {
    // argv0 is a non-configurable data property, so a proxy must return the
    // real value. Leave it alone. Go disables its built-in fetch transport
    // only when argv0 has the prefix "node". A path such as /usr/bin/node
    // does not, and workerd sets argv0 to "workerd". gh installs its own
    // fetch transport anyway.
    globalThis.process = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "cwd") return cwdFn;
        if (prop === "chdir") return chdirFn;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  } else {
    globalThis.process = {
      cwd: cwdFn,
      chdir: chdirFn,
      argv0: "gh",
      getuid: () => 0,
      getgid: () => 0,
      geteuid: () => 0,
      getegid: () => 0,
      getgroups: () => [],
      pid: 1,
      ppid: 0,
      umask: () => 0o22,
    };
  }
  return {
    cwdState,
    restore() {
      globalThis.fs = previous.fs;
      globalThis.process = previous.process;
      globalThis.path = previous.path;
    },
  };
}

/**
 * @param {object} options
 * @param {string[]} options.args arguments after the gh executable name
 * @param {Record<string, string> | Map<string, string>} [options.env]
 * @param {string} [options.cwd]
 * @param {Uint8Array | ArrayBuffer | string} [options.stdin]
 * @param {ReturnType<import("./memfs.js").createMemoryStore>} [options.store]
 * @param {typeof fetch} [options.fetch]
 * @param {WebAssembly.Module | Uint8Array | ArrayBuffer} options.wasm
 * @returns {Promise<{stdout: string, stderr: string, stdoutBytes: Uint8Array, stderrBytes: Uint8Array, exitCode: number}>}
 */
export async function runGh(options) {
  const run = queue.then(() => runGhOnce(options));
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function runGhOnce(options) {
  if (typeof globalThis.Go !== "function") {
    throw new Error("Go wasm runtime is not loaded. Call installWasmExec() or import the patched wasm_exec.js first.");
  }
  const cwd = options.cwd || "/";
  const envInput = envRecord(options.env);
  if (!envInput.HOME) envInput.HOME = "/home/gh";
  if (!envInput.USER) envInput.USER = "gh";
  if (!envInput.TERM) envInput.TERM = "dumb";
  if (!envInput.GH_NO_UPDATE_NOTIFIER) envInput.GH_NO_UPDATE_NOTIFIER = "1";
  envInput.PWD = resolvePath("/", cwd);
  const { argv, env } = fitArgsAndEnv(options.args ?? [], envInput);

  const store = options.store ?? createMemoryStore();
  const stdin = bytesOf(options.stdin);
  const host = installHost({ cwd });
  const linked = createGoFS({ store, stdin, cwdState: host.cwdState });
  globalThis.fs = linked.fs;

  const previousFetch = globalThis.fetch;
  if (options.fetch) globalThis.fetch = options.fetch;

  const go = new globalThis.Go();
  go.argv = argv;
  go.env = env;
  let exitCode = 0;
  go.exit = (code) => {
    exitCode = code;
  };

  try {
    const module = await moduleFor(options.wasm);
    const instance = await WebAssembly.instantiate(module, go.importObject);
    await go.run(instance);
    return {
      stdout: linked.stdoutText(),
      stderr: linked.stderrText(),
      stdoutBytes: linked.stdoutBytes(),
      stderrBytes: linked.stderrBytes(),
      exitCode,
    };
  } finally {
    if (options.fetch) globalThis.fetch = previousFetch;
    host.restore();
  }
}

export function decodeText(bytes) {
  return textDecoder.decode(bytes);
}
