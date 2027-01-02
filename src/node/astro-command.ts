import { RpcTarget } from "cloudflare:workers";

import type { WorkerCliHandler } from "./cli-handlers.js";
import { registerWorkerCli } from "./cli-handlers.js";
import type { CommandCtx, CommandResult, NodeDeps } from "./commands.js";
import { astroRootArg, unsupportedAstroReason } from "./astro-detect.js";
import { createLiveFs, type LiveFs } from "./live-fs.js";
import { emptyManifest, manifestFilePath, type MountManifest } from "./manifest.js";
import { normalizeAbs, posix, quoteSh } from "./paths.js";
import type { HostFs } from "./host-fs.js";

let registered = false;
let astroEnabled = true;

export function setAstroEnabled(enabled: boolean): void {
  astroEnabled = enabled;
}

export function ensureAstroHandler(): void {
  if (registered) return;
  registered = true;
  registerWorkerCli(astroHandler);
}

export function resetAstroHandlerForTests(): void {
  registered = false;
  astroEnabled = true;
}

export const astroHandler: WorkerCliHandler = {
  bins: ["astro"],
  async run(invocation, ctx, deps) {
    return astroCommand([...invocation.args], ctx, deps);
  },
};

export async function astroCommand(args: string[], ctx: CommandCtx, deps: NodeDeps): Promise<CommandResult> {
  const fallback = async (reason: string) => {
    const line = `astro: falling back to container: ${reason}`;
    console.error(line);
    const result = await deps.env.MJOLNIR.exec(["astro", ...args].map(quoteSh).join(" "), {
      cwd: ctx.cwd,
      env: envRecord(ctx.env),
      backend: "container",
    });
    return { ...result, stderr: `${line}\n${result.stderr}` };
  };

  if (!astroEnabled) return fallback("astro worker builds are disabled");
  const unsupported = unsupportedAstroReason(args);
  if (unsupported) return fallback(unsupported);
  if (args[0] !== "build") return fallback(`unsupported command "${args[0] ?? ""}"`);
  if (!deps.env.MJOLNIR.runAstro) return fallback("astro worker runner is unavailable");

  const root = astroRootArg(args, ctx.cwd);
  const manifest = await findManifest(ctx.fs, ctx.cwd);
  const live = createLiveFs({
    fs: ctx.fs,
    bucket: deps.env.PACKAGES,
    manifest,
  });
  const bridge = new AstroBridge(live, root);

  try {
    const result = await deps.env.MJOLNIR.runAstro({
      root,
      args,
      cwd: ctx.cwd,
      env: envRecord(ctx.env),
      bridge,
    });
    if (result.fallback) return fallback(result.fallback);
    if (result.exitCode !== 0) return fallback(result.stderr.trim() || "astro worker build failed");
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    return fallback(`astro worker failed: ${error instanceof Error ? error.message : error}`);
  }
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

class AstroBridge extends RpcTarget {
  constructor(
    private readonly live: LiveFs,
    private readonly root: string,
  ) {
    super();
  }

  async call(op: string, payload: Record<string, unknown>) {
    if (op === "resolve") {
      const { resolveForWorker } = await import("./astro-job.js");
      const resolved = await resolveForWorker(
        this.live as never,
        String(payload.root ?? this.root),
        String(payload.from ?? this.root),
        String(payload.spec ?? ""),
      );
      if (!resolved) return { error: "MODULE_NOT_FOUND", message: String(payload.spec ?? "") };
      return { text: resolved };
    }
    return this.live.call(op, payload);
  }
}
