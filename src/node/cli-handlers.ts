import type { CommandCtx, CommandResult, NodeDeps } from "./commands.js";

/**
 * A worker-side handler for one CLI. Return a result to finish the
 * invocation, or `null` to continue with the generic graph walk and,
 * when that walk requires it, the container.
 *
 * `tsc` and `biome` register themselves from the node shell entry.
 * `vitest` is the intended next handler.
 */
export interface WorkerCliHandler {
  /** Bin names this handler claims, without a path. */
  readonly bins: readonly string[];
  run(
    invocation: { bin: string; args: readonly string[]; scriptPath: string },
    ctx: CommandCtx,
    deps: NodeDeps,
  ): Promise<CommandResult | null>;
}

const handlers: WorkerCliHandler[] = [];

/** Register a CLI handler. Later handlers run only if an earlier one returns null. */
export function registerWorkerCli(handler: WorkerCliHandler): void {
  handlers.push(handler);
}

/** Drop every registered handler. Tests use this to isolate a case. */
export function resetWorkerCliHandlers(): void {
  handlers.length = 0;
}

/**
 * Ask registered handlers to run `bin`. `null` means no handler claimed it,
 * and the caller should walk the script graph.
 */
export async function dispatchWorkerCli(
  invocation: { bin: string; args: readonly string[]; scriptPath: string },
  ctx: CommandCtx,
  deps: NodeDeps,
): Promise<CommandResult | null> {
  for (const handler of handlers) {
    if (!handler.bins.includes(invocation.bin)) continue;
    const result = await handler.run(invocation, ctx, deps);
    if (result) return result;
  }
  return null;
}
