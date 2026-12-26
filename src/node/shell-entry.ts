import { biomeCommand, ensureBiomeHandler } from "./biome-command.js";
import { nodeCommand, npmCommand, npxCommand, type CommandCtx, type NodeDeps } from "./commands.js";
import { runnerSource } from "./generated/runner-source.js";
import { ensureTscHandler, tscCommand } from "./tsc-command.js";

/**
 * Registered by the shell worker. `env` is the dynamic worker's bindings:
 * `PACKAGES` (the R2 bucket) and `MJOLNIR` (the host router).
 */
export function nodeCommands(
  env: NodeDeps["env"],
  workerCommands: readonly string[],
  registry: string,
  biome?: NodeDeps["biome"],
): Array<{ name: string; execute(args: string[], ctx: CommandCtx): Promise<{ stdout: string; stderr: string; exitCode: number }> }> {
  const deps: NodeDeps = {
    env,
    registry,
    runnerSource,
    workerCommands: new Set(workerCommands),
    biome,
  };
  ensureTscHandler();
  ensureBiomeHandler();
  const commands = [
    { name: "npm", execute: (args: string[], ctx: CommandCtx) => npmCommand(args, ctx, deps) },
    { name: "npx", execute: (args: string[], ctx: CommandCtx) => npxCommand(args, ctx, deps) },
    { name: "node", execute: (args: string[], ctx: CommandCtx) => nodeCommand(args, ctx, deps) },
    { name: "tsc", execute: (args: string[], ctx: CommandCtx) => tscCommand(args, ctx, deps) },
    { name: "tsc6", execute: (args: string[], ctx: CommandCtx) => tscCommand(args, ctx, deps) },
  ];
  if (biome !== false && biome?.enabled !== false) {
    commands.push({ name: "biome", execute: (args: string[], ctx: CommandCtx) => biomeCommand(args, ctx, deps) });
  }
  return commands;
}
