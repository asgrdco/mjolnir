import { RpcTarget } from "cloudflare:workers";

import type { WorkerCliHandler } from "./cli-handlers.js";
import { registerWorkerCli } from "./cli-handlers.js";
import { parseBiomeArgs, unsupportedBiomeReason } from "./biome-cli.js";
import { DEFAULT_BIOME_GLOBS } from "./biome-glob.js";
import type { CommandCtx, CommandResult, NodeDeps } from "./commands.js";
import type { HostFs } from "./host-fs.js";
import { createLiveFs, type LiveFs } from "./live-fs.js";
import { emptyManifest, manifestFilePath, type MountManifest } from "./manifest.js";
import { normalizeAbs, posix, quoteSh } from "./paths.js";
import { createReader } from "./reader.js";

export interface ResolvedBiomeOptions {
  enabled: boolean;
  globs: string[];
  changedOnly: boolean;
}

const WASM_DIR = "node_modules/@biomejs/wasm-bundler";

let registered = false;

export function ensureBiomeHandler(): void {
  if (registered) return;
  registered = true;
  registerWorkerCli(biomeHandler);
}

export function resetBiomeHandlerForTests(): void {
  registered = false;
}

export const biomeHandler: WorkerCliHandler = {
  bins: ["biome"],
  async run(invocation, ctx, deps) {
    return biomeCommand([...invocation.args], ctx, deps, invocation.scriptPath);
  },
};

export function resolveBiomeOptions(options: NodeDeps["biome"]): ResolvedBiomeOptions {
  if (options === false || options?.enabled === false) {
    return { enabled: false, globs: [...DEFAULT_BIOME_GLOBS], changedOnly: true };
  }
  return {
    enabled: true,
    globs: options?.globs?.length ? [...options.globs] : [...DEFAULT_BIOME_GLOBS],
    changedOnly: options?.changedOnly !== false,
  };
}

export async function biomeCommand(
  args: string[],
  ctx: CommandCtx,
  deps: NodeDeps,
  scriptPath?: string,
): Promise<CommandResult> {
  const options = resolveBiomeOptions(deps.biome);
  const fallback = async (reason: string) => {
    console.warn(`mjolnir: biome falling back to the container: ${reason}`);
    return deps.env.MJOLNIR.exec(["biome", ...args].map(quoteSh).join(" "), {
      cwd: ctx.cwd,
      env: envRecord(ctx.env),
      backend: "container",
    });
  };

  if (!options.enabled) return fallback("biome is disabled");
  const unsupported = unsupportedBiomeReason(args);
  if (unsupported) return fallback(`unsupported flag or subcommand ${unsupported}`);

  const parsed = parseBiomeArgs(args);
  const manifest = await findManifest(ctx.fs, ctx.cwd);
  const reader = createReader(ctx.fs, deps.env.PACKAGES, manifest);
  const install = await findWasmBundler(reader, ctx.cwd, scriptPath);
  if (!install && parsed.command !== "help") return fallback("@biomejs/wasm-bundler is not installed");
  if (!deps.env.MJOLNIR.runBiome) return fallback("worker Biome runner is unavailable");

  const live = createLiveFs({
    fs: ctx.fs,
    bucket: deps.env.PACKAGES,
    manifest,
  });
  const bridge = new BiomeBridge(live);

  try {
    const result = await deps.env.MJOLNIR.runBiome({
      wasmPath: install?.wasmPath ?? "",
      gluePath: install?.gluePath ?? "",
      version: install?.version ?? "0.0.0",
      args,
      cwd: ctx.cwd,
      globs: options.globs,
      changedOnly: options.changedOnly,
      bridge,
    });
    if (result.fallback) return fallback(String(result.fallback));
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    return {
      stdout: "",
      stderr: `biome: ${error instanceof Error ? error.message : error}\n`,
      exitCode: 1,
    };
  }
}

export async function findWasmBundler(
  reader: { stat(path: string): Promise<{ kind: string } | null>; read(path: string): Promise<Uint8Array | null> },
  cwd: string,
  scriptPath?: string,
): Promise<{ wasmPath: string; gluePath: string; version: string } | null> {
  const candidates: string[] = [];
  if (scriptPath) {
    candidates.push(posix.join(posix.dirname(scriptPath), "../@biomejs/wasm-bundler"));
    candidates.push(posix.join(posix.dirname(scriptPath), "../../@biomejs/wasm-bundler"));
  }
  let current = normalizeAbs(cwd);
  for (;;) {
    candidates.push(posix.join(current, WASM_DIR));
    const parent = posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const dir of candidates) {
    const wasmPath = posix.join(dir, "biome_wasm_bg.wasm");
    const gluePath = posix.join(dir, "biome_wasm_bg.js");
    const wasm = await reader.stat(wasmPath);
    const glue = await reader.stat(gluePath);
    if ((wasm?.kind === "file" || wasm?.kind === "symlink") && (glue?.kind === "file" || glue?.kind === "symlink")) {
      const version = await readVersion(reader, dir);
      return { wasmPath, gluePath, version };
    }
  }
  return null;
}

async function readVersion(
  reader: { read(path: string): Promise<Uint8Array | null> },
  dir: string,
): Promise<string> {
  const biomePkg = await reader.read(posix.join(posix.dirname(dir), "biome/package.json"));
  const wasmPkg = await reader.read(posix.join(dir, "package.json"));
  for (const bytes of [biomePkg, wasmPkg]) {
    if (!bytes) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      continue;
    }
  }
  return "2.6.12";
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

class BiomeBridge extends RpcTarget {
  constructor(private readonly live: LiveFs) {
    super();
  }

  call(op: string, payload: Record<string, unknown>) {
    return this.live.call(op, payload);
  }
}
