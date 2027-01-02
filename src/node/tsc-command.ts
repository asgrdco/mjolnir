import { RpcTarget } from "cloudflare:workers";

import { noteFallback, runIdFromEnv, withFallbackStderr } from "../fallback-event.js";
import type { WorkerCliHandler } from "./cli-handlers.js";
import { registerWorkerCli } from "./cli-handlers.js";
import type { CommandCtx, CommandResult, NodeDeps } from "./commands.js";
import { createLiveFs, type LiveFs } from "./live-fs.js";
import { emptyManifest, manifestFilePath, type MountManifest } from "./manifest.js";
import { normalizeAbs, posix, quoteSh } from "./paths.js";
import { createReader } from "./reader.js";
import type { HostFs } from "./host-fs.js";

const WATCH_FLAGS = new Set(["--watch", "-w", "--watchFile", "--watchDirectory"]);
const PROFILE_FLAGS = new Set(["--generateTrace", "--generateCpuProfile"]);

let registered = false;

export function ensureTscHandler(): void {
  if (registered) return;
  registered = true;
  registerWorkerCli(tscHandler);
}

export function resetTscHandlerForTests(): void {
  registered = false;
}

export const tscHandler: WorkerCliHandler = {
  bins: ["tsc", "tsc6"],
  async run(invocation, ctx, deps) {
    return tscCommand([...invocation.args], ctx, deps, invocation.scriptPath);
  },
};

export async function tscCommand(
  args: string[],
  ctx: CommandCtx,
  deps: NodeDeps,
  scriptPath?: string,
): Promise<CommandResult> {
  const fallback = async (reason: string) => {
    const line = await noteFallback(deps.env.MJOLNIR, {
      command: "tsc",
      handler: "tsc",
      reason,
      detail: args.join(" "),
      runId: runIdFromEnv(ctx.env),
    });
    const result = await deps.env.MJOLNIR.exec(["tsc", ...args].map(quoteSh).join(" "), {
      cwd: ctx.cwd,
      env: envRecord(ctx.env),
      backend: "container",
    });
    return { ...result, stderr: withFallbackStderr(line, result.stderr) };
  };

  const unsupported = unsupportedTscReason(args);
  if (unsupported) return fallback(`unsupported flag ${unsupported}`);

  const manifest = await findManifest(ctx.fs, ctx.cwd);
  const reader = createReader(ctx.fs, deps.env.PACKAGES, manifest);
  const compilerPath = await findJsCompiler(reader, ctx.cwd, scriptPath);
  if (!compilerPath) return fallback("no JavaScript compiler (_tsc.js); TypeScript 7+ native binaries cannot run on the worker");

  const projectFallback = await projectNeedsFallback(reader, ctx.cwd, args);
  if (projectFallback) return fallback(projectFallback);

  if (!deps.env.MJOLNIR.runTsc) return fallback("worker tsc runner is unavailable");

  const live = createLiveFs({
    fs: ctx.fs,
    bucket: deps.env.PACKAGES,
    manifest,
  });
  const bridge = new TscBridge(live);

  try {
    const result = await deps.env.MJOLNIR.runTsc({
      compilerPath,
      args,
      cwd: ctx.cwd,
      env: envRecord(ctx.env),
      bridge,
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    return {
      stdout: "",
      stderr: `tsc: ${error instanceof Error ? error.message : error}\n`,
      exitCode: 1,
    };
  }
}

export function unsupportedTscReason(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (WATCH_FLAGS.has(arg) || arg.startsWith("--watch")) return arg;
    if (PROFILE_FLAGS.has(arg) || arg.startsWith("--generateTrace") || arg.startsWith("--generateCpuProfile")) return arg;
  }
  return null;
}

export async function findJsCompiler(
  reader: { stat(path: string): Promise<{ kind: string } | null>; read(path: string): Promise<Uint8Array | null> },
  cwd: string,
  scriptPath?: string,
): Promise<string | null> {
  const candidates: string[] = [];
  if (scriptPath) {
    const dir = posix.dirname(scriptPath);
    candidates.push(posix.join(dir, "../lib/_tsc.js"));
    candidates.push(posix.join(dir, "_tsc.js"));
    candidates.push(posix.join(dir, "lib/_tsc.js"));
  }
  let current = normalizeAbs(cwd);
  for (;;) {
    candidates.push(posix.join(current, "node_modules/typescript/lib/_tsc.js"));
    candidates.push(posix.join(current, "node_modules/typescript-js/lib/_tsc.js"));
    candidates.push(posix.join(current, "node_modules/@typescript/old/lib/_tsc.js"));
    const parent = posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const candidate of candidates) {
    const path = posix.normalize(candidate);
    const stat = await reader.stat(path);
    if (stat?.kind === "file" || stat?.kind === "symlink") {
      const bytes = await reader.read(path);
      if (bytes && looksLikeJsCompiler(bytes)) return path;
    }
  }
  return null;
}

function looksLikeJsCompiler(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 1024) return false;
  const head = new TextDecoder().decode(bytes.subarray(0, 64));
  return head.includes("typescript") || head.includes("Copyright") || head.startsWith("/*!") || head.includes("use strict");
}

async function projectNeedsFallback(
  reader: { read(path: string): Promise<Uint8Array | null> },
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  const config = configPath(cwd, args);
  if (!config) return null;
  const bytes = await reader.read(config);
  if (!bytes) return null;
  try {
    const text = new TextDecoder().decode(bytes);
    const json = JSON.parse(stripJsonc(text)) as {
      watchOptions?: unknown;
      compilerOptions?: { plugins?: unknown };
    };
    if (json.watchOptions) return `${config} sets watchOptions`;
    if (Array.isArray(json.compilerOptions?.plugins) && json.compilerOptions.plugins.length > 0) {
      return `${config} sets compilerOptions.plugins`;
    }
  } catch {
    return null;
  }
  return null;
}

function configPath(cwd: string, args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-p" || arg === "--project") {
      const value = args[i + 1];
      if (!value) return null;
      const full = value.startsWith("/") ? value : posix.join(cwd, value);
      return full.endsWith(".json") ? full : posix.join(full, "tsconfig.json");
    }
    if (arg.startsWith("--project=")) {
      const value = arg.slice("--project=".length);
      const full = value.startsWith("/") ? value : posix.join(cwd, value);
      return full.endsWith(".json") ? full : posix.join(full, "tsconfig.json");
    }
  }
  if (args.some((arg) => arg.startsWith("-") && arg !== "--noEmit" && !arg.startsWith("--pretty"))) {
    // Still check the default tsconfig; CLI flags can mix with a project file.
  }
  return posix.join(cwd, "tsconfig.json");
}

function stripJsonc(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

async function findManifest(fs: HostFs, cwd: string): Promise<MountManifest> {
  let dir = normalizeAbs(cwd);
  for (;;) {
    const file = manifestFilePath(dir);
    if (await fs.exists(file)) {
      try {
        return JSON.parse(await fs.readFile(file)) as MountManifest;
      } catch {
        return emptyManifest();
      }
    }
    const parent = posix.dirname(dir);
    if (parent === dir) return emptyManifest();
    dir = parent;
  }
}

function envRecord(env: Map<string, string> | Record<string, string>): Record<string, string> {
  if (env instanceof Map) return Object.fromEntries(env);
  return { ...env };
}

class TscBridge extends RpcTarget {
  constructor(private readonly live: LiveFs) {
    super();
  }

  call(op: string, payload: Record<string, unknown>) {
    return this.live.call(op, payload);
  }
}
