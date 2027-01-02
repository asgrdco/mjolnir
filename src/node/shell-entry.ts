import { nodeCommand, npmCommand, npxCommand, type CommandCtx, type NodeDeps } from "./commands.js";
import { runnerSource } from "./generated/runner-source.js";
import { astroCommand, ensureAstroHandler, setAstroEnabled } from "./astro-command.js";
import { ensureTscHandler, tscCommand } from "./tsc-command.js";

/**
 * Registered by the shell worker. `env` is the dynamic worker's bindings:
 * `PACKAGES` (the R2 bucket) and `MJOLNIR` (the host router).
 */
export function nodeCommands(
  env: NodeDeps["env"],
  workerCommands: readonly string[],
  registry: string,
): Array<{ name: string; execute(args: string[], ctx: CommandCtx): Promise<{ stdout: string; stderr: string; exitCode: number }> }> {
  const deps: NodeDeps = {
    env,
    registry,
    runnerSource,
    workerCommands: new Set(workerCommands),
  };
  ensureTscHandler();
  ensureAstroHandler();
  setAstroEnabled(workerCommands.includes("astro"));
  return [
    { name: "npm", execute: (args, ctx) => npmCommand(args, ctx, deps) },
    { name: "npx", execute: (args, ctx) => npxCommand(args, ctx, deps) },
    { name: "node", execute: (args, ctx) => nodeCommand(args, ctx, deps) },
    { name: "tsc", execute: (args, ctx) => tscCommand(args, ctx, deps) },
    { name: "tsc6", execute: (args, ctx) => tscCommand(args, ctx, deps) },
    { name: "astro", execute: (args, ctx) => astroCommand(args, ctx, deps) },
  ];
}
