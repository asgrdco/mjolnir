import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import tls from "node:tls";

import { isBuiltin } from "./bundle.js";
import { fsError, moduleNotFound } from "./errors.js";
import { ROOT_CERTIFICATES } from "./generated/ca-roots.js";
import { NODE_MODULE_VERSION, NODE_VERSION } from "./limits.js";
import { createPromiseFs, type FsBridge } from "./promise-fs.js";
import { quoteSh } from "./paths.js";
import { createX509 } from "./x509.js";

export interface RunInput {
  filename: string;
  entryId: string;
  argv: string[];
  execArgv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  /** Host URL and session token. The Dynamic Worker uses them; unit tests pass a bridge instead. */
  host?: string;
  token?: string;
  /** `${from}\0${spec}` → absolute module id, produced with the graph. */
  resolutions?: Record<string, string>;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ModuleFn = (
  require: (spec: string) => unknown,
  module: { exports: unknown; id: string; filename: string },
  exports: unknown,
  filename: string,
  dirname: string,
  process: ReturnType<typeof createProcess>,
  Buffer: typeof import("node:buffer").Buffer,
  console: Console,
) => unknown;

export interface RuntimeBridge extends FsBridge {
  shell?(
    command: string,
    options: { cwd?: string; env?: Record<string, string> },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

class ExitSignal extends Error {
  constructor(readonly exitCode: number) {
    super("process.exit");
  }
}

/**
 * Run a precompiled module table. `fs/promises` calls go through `bridge`
 * to the live workspace. The same function runs in unit tests and inside
 * the Dynamic Worker. There is no `eval` and no `new Function` on this path.
 */
export async function runWithModules(
  input: RunInput,
  modules: Record<string, ModuleFn>,
  bridge?: RuntimeBridge,
): Promise<RunResult> {
  let cwd = input.cwd || "/";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fsBinding = createPromiseFs(
    {
      call: (op, payload) => bridge?.call(op, payload) ?? Promise.resolve({ error: "ENOSYS", message: "no filesystem bridge" }),
    },
    () => cwd,
  );
  const proc = createProcess({
    argv: input.argv,
    execArgv: input.execArgv,
    cwd: () => cwd,
    chdir: (next) => {
      cwd = next;
    },
    env: { ...input.env },
    stdin: input.stdin,
    stdout,
    stderr,
  });
  const consoleImpl = makeConsole(stdout, stderr);
  const require = makeRequire(input.entryId, modules, input.resolutions ?? {}, fsBinding, proc, bridge, consoleImpl);
  const previous = {
    process: globalThis.process,
    Buffer: (globalThis as { Buffer?: typeof Buffer }).Buffer,
    console: globalThis.console,
  };
  (globalThis as { process?: unknown }).process = proc;
  (globalThis as { Buffer?: typeof Buffer }).Buffer = Buffer;
  globalThis.console = consoleImpl;
  let exitCode = 0;
  try {
    const main = modules[input.entryId];
    if (!main) throw moduleNotFound(input.filename);
    const module = { exports: {} as unknown, id: input.filename, filename: input.filename };
    const returned = main(
      require,
      module,
      module.exports,
      input.filename,
      path.posix.dirname(input.filename),
      proc,
      Buffer,
      consoleImpl,
    );
    if (returned && typeof (returned as Promise<unknown>).then === "function") await returned;
    exitCode = proc.exitCode ?? 0;
  } catch (error) {
    if (error instanceof ExitSignal) exitCode = error.exitCode;
    else {
      stderr.push(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      exitCode = 1;
    }
  } finally {
    globalThis.process = previous.process;
    (globalThis as { Buffer?: typeof Buffer }).Buffer = previous.Buffer;
    globalThis.console = previous.console;
  }
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

function createProcess(options: {
  argv: string[];
  execArgv: string[];
  cwd: () => string;
  chdir: (next: string) => void;
  env: Record<string, string>;
  stdin: string;
  stdout: string[];
  stderr: string[];
}) {
  const stdin = Readable.from([Buffer.from(options.stdin)]);
  const stdout = new Writable({
    write(chunk, _enc, cb) {
      options.stdout.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      cb();
    },
  });
  const stderr = new Writable({
    write(chunk, _enc, cb) {
      options.stderr.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      cb();
    },
  });
  const proc = {
    argv: options.argv,
    argv0: "node",
    execArgv: options.execArgv,
    execPath: "/workspace/.mjolnir/node",
    version: `v${NODE_VERSION}`,
    versions: { node: NODE_VERSION, modules: NODE_MODULE_VERSION },
    platform: "linux",
    arch: "x64",
    pid: 1,
    ppid: 0,
    env: options.env,
    exitCode: undefined as number | undefined,
    stdin,
    stdout,
    stderr,
    cwd: () => options.cwd(),
    chdir(next: string) {
      options.chdir(path.posix.resolve(options.cwd(), next));
    },
    exit(code?: number) {
      throw new ExitSignal(code ?? proc.exitCode ?? 0);
    },
    nextTick(cb: (...args: unknown[]) => void, ...args: unknown[]) {
      queueMicrotask(() => cb(...args));
    },
    hrtime: Object.assign(
      (prev?: [number, number]) => {
        const now = process.hrtime();
        if (!prev) return now;
        let seconds = now[0] - prev[0];
        let nanos = now[1] - prev[1];
        if (nanos < 0) {
          seconds -= 1;
          nanos += 1e9;
        }
        return [seconds, nanos] as [number, number];
      },
      { bigint: () => process.hrtime.bigint() },
    ),
    uptime: () => process.uptime(),
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
    umask: () => 0o22,
    kill(pid: number) {
      if (pid === proc.pid) proc.exit(0);
      throw fsError("ENOSYS", "kill");
    },
    binding() {
      throw fsError("ENOSYS", "binding", undefined, "process.binding is not available");
    },
    dlopen() {
      throw fsError("ENOSYS", "dlopen", undefined, "native addons are not available");
    },
    on() {
      return proc;
    },
    once() {
      return proc;
    },
    off() {
      return proc;
    },
    emit() {
      return false;
    },
    getBuiltinModule(name: string) {
      return undefined as unknown;
      void name;
    },
  };
  return proc;
}

function makeConsole(stdout: string[], stderr: string[]) {
  const format = (args: unknown[]) => args.map((value) => (typeof value === "string" ? value : inspect(value))).join(" ");
  return {
    log: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    info: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    debug: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    warn: (...args: unknown[]) => stderr.push(`${format(args)}\n`),
    error: (...args: unknown[]) => stderr.push(`${format(args)}\n`),
    trace: (...args: unknown[]) => stderr.push(`${format(args)}\n`),
    dir: (value: unknown) => stdout.push(`${inspect(value)}\n`),
  } as unknown as Console;
}

function inspect(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function makeRequire(
  entryId: string,
  modules: Record<string, ModuleFn>,
  resolutions: Record<string, string>,
  fsBinding: ReturnType<typeof createPromiseFs>,
  proc: ReturnType<typeof createProcess>,
  bridge: RuntimeBridge | undefined,
  consoleImpl: Console,
) {
  const cache = new Map<string, unknown>();
  const hostRequire = createRequire("file:///workspace/package.json");
  const builtins = builtinMap(fsBinding, proc, bridge, hostRequire);

  function require(spec: string): unknown {
    const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
    if (Object.prototype.hasOwnProperty.call(builtins, spec) || Object.prototype.hasOwnProperty.call(builtins, bare)) {
      return builtins[spec] ?? builtins[bare];
    }
    if (isBuiltin(spec)) throw fsError("ENOSYS", "require", spec, `${spec} is not implemented in this node`);
    const filename = spec;
    if (cache.has(filename)) return cache.get(filename);
    const main = modules[filename];
    if (!main) throw moduleNotFound(spec);
    const module = { exports: {} as unknown, id: filename, filename };
    cache.set(filename, module.exports);
    const returned = main(
      requireFrom(filename),
      module,
      module.exports,
      filename,
      path.posix.dirname(filename),
      proc,
      Buffer,
      consoleImpl,
    );
    if (returned && typeof (returned as Promise<unknown>).then === "function") {
      throw fsError("ENOSYS", "require", spec, "required modules cannot use top-level await");
    }
    cache.set(filename, module.exports);
    return module.exports;
  }

  function requireFrom(filename: string) {
    const local = (spec: string) => {
      const mapped = resolutions[`${filename}\0${spec}`];
      if (mapped) return require(mapped);
      if (spec.startsWith(".") || spec.startsWith("/")) return require(resolveRelative(filename, spec, modules));
      return require(spec);
    };
    local.resolve = (spec: string) => resolutions[`${filename}\0${spec}`] ?? (spec.startsWith(".") ? resolveRelative(filename, spec, modules) : spec);
    return local;
  }

  return requireFrom(entryId);
}

function resolveRelative(from: string, spec: string, modules: Record<string, ModuleFn>): string {
  const base = path.posix.normalize(path.posix.resolve(path.posix.dirname(from), spec));
  const candidates = [base, `${base}.js`, `${base}.json`, `${base}.cjs`, `${base}/index.js`, `${base}/package.json`];
  for (const candidate of candidates) if (modules[candidate]) return candidate;
  throw moduleNotFound(spec);
}

function builtinMap(
  fsBinding: ReturnType<typeof createPromiseFs>,
  proc: ReturnType<typeof createProcess>,
  bridge: RuntimeBridge | undefined,
  hostRequire: NodeRequire,
): Record<string, unknown> {
  const os = hostRequire("node:os") as typeof import("node:os");
  const crypto = hostRequire("node:crypto") as typeof import("node:crypto");
  const osShim = {
    arch: () => "x64",
    platform: () => "linux",
    release: () => "6.12.0-mjolnir",
    type: () => "Linux",
    endianness: () => "LE",
    hostname: () => "workspace",
    homedir: () => proc.env.HOME || "/workspace",
    tmpdir: () => "/tmp",
    EOL: "\n",
    devNull: "/dev/null",
    constants: os.constants,
    cpus: () => [],
    freemem: () => 0,
    totalmem: () => 0,
    uptime: () => proc.uptime(),
    userInfo: () => ({ uid: 1000, gid: 1000, username: "workspace", homedir: proc.env.HOME || "/workspace", shell: "/bin/sh" }),
    networkInterfaces: () => ({}),
  };
  const cryptoShim = Object.create(crypto) as typeof crypto;
  (cryptoShim as { X509Certificate: unknown }).X509Certificate = createX509;
  const tlsShim = new Proxy(tls, {
    get(target, prop, receiver) {
      if (prop === "rootCertificates") {
        return tls.rootCertificates?.length ? tls.rootCertificates : ROOT_CERTIFICATES;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const child = createChildProcess(proc, bridge);
  const http = createHttp("http");
  const https = createHttp("https");
  return {
    fs: fsBinding.fs,
    "fs/promises": fsBinding.promises,
    path,
    "path/posix": path.posix,
    os: osShim,
    child_process: child,
    process: proc,
    buffer: { Buffer, ...hostRequire("node:buffer") },
    crypto: cryptoShim,
    tls: tlsShim,
    stream: hostRequire("node:stream"),
    events: hostRequire("node:events"),
    util: hostRequire("node:util"),
    url: hostRequire("node:url"),
    querystring: hostRequire("node:querystring"),
    assert: hostRequire("node:assert"),
    zlib: hostRequire("node:zlib"),
    string_decoder: hostRequire("node:string_decoder"),
    module: { builtinModules: Object.keys(BUILTINS_LIST), createRequire: () => requireFromHost(), _nodeModulePaths: () => [] },
    http,
    https,
    net: unsupported("net"),
    dns: unsupported("dns"),
    cluster: unsupported("cluster"),
    worker_threads: unsupported("worker_threads"),
    vm: unsupported("vm"),
    tty: { isatty: () => false },
    readline: unsupported("readline"),
  };

  function requireFromHost() {
    return (spec: string) => {
      throw moduleNotFound(spec);
    };
  }
}

const BUILTINS_LIST = ["fs", "path", "os", "child_process", "crypto", "tls", "http", "https"];

function unsupported(name: string): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return undefined;
        throw fsError("ENOSYS", String(prop), undefined, `${name}.${String(prop)} is not available in this node`);
      },
    },
  );
}

function createChildProcess(proc: ReturnType<typeof createProcess>, bridge: RuntimeBridge | undefined) {
  const sync = (name: string) => () => {
    throw fsError("ENOSYS", name, undefined, `${name} cannot block on the shell inside a Dynamic Worker. Use the async form.`);
  };
  function commandLine(file: string, args: readonly string[] | undefined, shell: boolean): string {
    if (shell) return file;
    return [file, ...(args ?? [])].map((part) => quoteSh(String(part))).join(" ");
  }
  function spawn(file: string, args?: readonly string[] | { shell?: boolean; cwd?: string; env?: Record<string, string> }, options?: { shell?: boolean; cwd?: string; env?: Record<string, string> }) {
    const opts = (Array.isArray(args) || args === undefined ? (options ?? {}) : args) as {
      shell?: boolean;
      cwd?: string;
      env?: Record<string, string>;
    };
    const argv = Array.isArray(args) ? args : [];
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: Writable;
      pid: number;
      exitCode: number | null;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    child.pid = 2;
    child.exitCode = null;
    child.kill = () => true;
    const line = commandLine(file, argv, opts.shell === true);
    queueMicrotask(async () => {
      try {
        if (!bridge?.shell) throw fsError("ENOSYS", "spawn", undefined, "child_process has no shell bridge");
        const result = await bridge.shell(line, {
          cwd: opts.cwd ?? proc.cwd(),
          env: opts.env ?? proc.env,
        });
        child.exitCode = result.exitCode;
        if (result.stdout) child.stdout.write(result.stdout);
        if (result.stderr) child.stderr.write(result.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", result.exitCode, null);
        child.emit("close", result.exitCode, null);
      } catch (error) {
        child.emit("error", error);
      }
    });
    return child;
  }
  function exec(command: string, options?: { cwd?: string; env?: Record<string, string>; encoding?: string } | ((err: unknown, stdout?: string, stderr?: string) => void), cb?: (err: unknown, stdout?: string, stderr?: string) => void) {
    const opts = typeof options === "function" ? {} : (options ?? {});
    const callback = typeof options === "function" ? options : cb;
    const child = spawn(command, [], { ...opts, shell: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("close", (code: number) => {
      const stdout = Buffer.concat(out).toString();
      const stderr = Buffer.concat(err).toString();
      if (code) callback?.(Object.assign(new Error(`Command failed: ${command}`), { code, stdout, stderr }), stdout, stderr);
      else callback?.(null, stdout, stderr);
    });
    return child;
  }
  return {
    spawn,
    exec,
    execFile: exec,
    fork: (modulePath: string, args: string[] = [], options?: { cwd?: string; env?: Record<string, string> }) =>
      spawn("node", [modulePath, ...args], options),
    spawnSync: sync("spawnSync"),
    execSync: sync("execSync"),
    execFileSync: sync("execFileSync"),
  };
}

function createHttp(protocol: "http" | "https") {
  function request(url: string | URL, options?: { method?: string; headers?: Record<string, string> } | ((res: Readable) => void), cb?: (res: Readable) => void) {
    const opts = typeof options === "function" ? {} : (options ?? {});
    const callback = typeof options === "function" ? options : cb;
    const chunks: Buffer[] = [];
    const req = new Writable({
      write(chunk, _enc, done) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        done();
      },
      async final(done) {
        try {
          const response = await fetch(url, {
            method: opts.method ?? (chunks.length ? "POST" : "GET"),
            headers: opts.headers,
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          });
          const incoming = Readable.from([Buffer.from(await response.arrayBuffer())]) as Readable & {
            statusCode: number;
            headers: Record<string, string>;
          };
          incoming.statusCode = response.status;
          incoming.headers = Object.fromEntries(response.headers);
          callback?.(incoming);
          req.emit("response", incoming);
          done();
        } catch (error) {
          req.emit("error", error);
          done();
        }
      },
    }) as Writable & { abort: () => void };
    req.abort = () => {};
    return req;
  }
  function get(url: string | URL, options?: { method?: string; headers?: Record<string, string> } | ((res: Readable) => void), cb?: (res: Readable) => void) {
    const req = request(url, options, cb);
    req.end();
    return req;
  }
  return {
    request,
    get,
    Agent: class Agent {},
    globalAgent: {},
    STATUS_CODES: { 200: "OK", 404: "Not Found" },
    protocol,
  };
}

