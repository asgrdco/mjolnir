import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import path from "node:path";

import { NODE_MODULE_VERSION, NODE_VERSION } from "./limits.js";
import { createSyncFs, type SyncFsChange, type TscSnapshot } from "./sync-fs.js";

export interface TscRunInput {
  compilerPath: string;
  compilerSource?: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  snapshot: TscSnapshot;
}

export interface TscRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  misses: string[];
  changes: SyncFsChange[];
}

export type CompilerMain = (
  require: (spec: string) => unknown,
  module: { exports: unknown },
  exports: unknown,
  filename: string,
  dirname: string,
  process: unknown,
  Buffer: typeof import("node:buffer").Buffer,
  console: Console,
) => unknown;

class ExitSignal extends Error {
  constructor(readonly exitCode: number) {
    super("process.exit");
  }
}

/**
 * Run a JavaScript TypeScript compiler against an in-memory snapshot.
 * `_tsc.js` is CommonJS and calls `process.exit`; this wrapper supplies
 * `require`, `fs`, and a process object the Worker can host.
 */
export async function runTscCompiler(input: TscRunInput, main: CompilerMain): Promise<TscRunResult> {
  let cwd = input.cwd || "/workspace";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const memory = createSyncFs(input.snapshot, () => cwd);
  const proc = createProcess({
    argv: ["node", input.compilerPath, ...input.args],
    cwd: () => cwd,
    chdir: (next) => {
      cwd = next;
    },
    env: { ...input.env },
    stdout,
    stderr,
  });
  const consoleImpl = makeConsole(stdout, stderr);
  const require = makeRequire(memory.fs, proc);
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
    const module = { exports: {} as unknown };
    main(require, module, module.exports, input.compilerPath, path.posix.dirname(input.compilerPath), proc, Buffer, consoleImpl);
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
  return {
    exitCode,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    misses: [...memory.misses],
    changes: memory.changes,
  };
}

/** Wrap `_tsc.js` as an ESM module. Do not rewrite it: the bundle is full of `import` strings. */
export function wrapCompilerModule(source: string): string {
  return `export function main(require, module, exports, __filename, __dirname, process, Buffer, console) {\n${source}\n}\n`;
}

function makeRequire(fs: Record<string, unknown>, proc: ReturnType<typeof createProcess>) {
  const hostRequire = createRequire("file:///workspace/package.json");
  const pathModule = path.posix ? path : hostRequire("node:path");
  return (spec: string) => {
    const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
    if (bare === "fs") return fs;
    if (bare === "path") return pathModule;
    if (bare === "os") {
      const os = hostRequire("node:os") as typeof import("node:os");
      return {
        ...os,
        platform: () => "linux",
        arch: () => "x64",
        EOL: "\n",
        homedir: () => proc.env.HOME || "/workspace",
        tmpdir: () => "/tmp",
      };
    }
    if (bare === "crypto") return hostRequire("node:crypto");
    if (bare === "perf_hooks") {
      const perf = (globalThis as { performance?: { now(): number } }).performance;
      return { performance: perf ?? { now: () => Date.now() } };
    }
    if (bare === "inspector") return {};
    if (bare === "module") return hostRequire("node:module");
    if (bare === "source-map-support") {
      throw new Error("source-map-support is not installed");
    }
    throw Object.assign(new Error(`Cannot find module '${spec}'`), { code: "MODULE_NOT_FOUND" });
  };
}

function createProcess(options: {
  argv: string[];
  cwd: () => string;
  chdir: (next: string) => void;
  env: Record<string, string>;
  stdout: string[];
  stderr: string[];
}) {
  const proc = {
    argv: options.argv,
    argv0: "node",
    execArgv: [] as string[],
    execPath: "/workspace/.mjolnir/node",
    version: `v${NODE_VERSION}`,
    versions: { node: NODE_VERSION, modules: NODE_MODULE_VERSION },
    platform: "linux",
    arch: "x64",
    pid: 1,
    ppid: 0,
    browser: false,
    env: options.env,
    exitCode: undefined as number | undefined,
    stdout: {
      write(chunk: unknown) {
        options.stdout.push(String(chunk));
        return true;
      },
      columns: 80,
      isTTY: false,
    },
    stderr: {
      write(chunk: unknown) {
        options.stderr.push(String(chunk));
        return true;
      },
      isTTY: false,
    },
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
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
    on() {
      return proc;
    },
    once() {
      return proc;
    },
  };
  return proc;
}

function makeConsole(stdout: string[], stderr: string[]) {
  const format = (args: unknown[]) => args.map((value) => (typeof value === "string" ? value : String(value))).join(" ");
  return {
    log: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    info: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    debug: (...args: unknown[]) => stdout.push(`${format(args)}\n`),
    warn: (...args: unknown[]) => stderr.push(`${format(args)}\n`),
    error: (...args: unknown[]) => stderr.push(`${format(args)}\n`),
  } as unknown as Console;
}
