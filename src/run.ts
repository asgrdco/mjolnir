import { ContainerKeeper } from "./container-keeper.js";
import { decideBackend } from "./routing.js";
import type { MjolnirExecOptions, MjolnirExecResult, RouteDecision } from "./types.js";

export interface RoutedExec {
  exec(
    command: string,
    options: {
      backend?: string;
      encoding: "utf8";
      cwd?: string;
      env?: Record<string, string>;
      stdin?: Uint8Array | string;
      timeoutMs?: number;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export interface RunRoutedOptions {
  command: string;
  execOptions?: MjolnirExecOptions;
  workerCommands: ReadonlySet<string>;
  workerBackendId: string;
  containerBackendId: string;
  env?: Record<string, string>;
  keeper: ContainerKeeper;
  runtime: RoutedExec;
}

/**
 * Run one script on the worker or the container.
 * Container commands reset the idle timer in a `finally`, including
 * when the command throws, so a failed launch does not leave the
 * previous deadline in place once the container is actually up.
 */
export async function runRoutedCommand(options: RunRoutedOptions): Promise<MjolnirExecResult> {
  const decision = decideBackend(options.command, options.workerCommands, {
    workerBackendId: options.workerBackendId,
    containerBackendId: options.containerBackendId,
  });
  const backend = resolveBackend(options.execOptions?.backend, decision, options);
  const useContainer = backend === options.containerBackendId;
  let container: "reuse" | "start" | undefined;
  if (useContainer) container = await options.keeper.beforeCommand();
  try {
    const result = await options.runtime.exec(options.command, {
      backend,
      encoding: "utf8",
      cwd: options.execOptions?.cwd,
      env: { ...options.env, ...options.execOptions?.env },
      stdin: options.execOptions?.stdin,
      timeoutMs: options.execOptions?.timeoutMs,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      backend,
      decision,
      ...(container === undefined ? {} : { container }),
    };
  } finally {
    if (useContainer) await options.keeper.afterCommand();
  }
}

function resolveBackend(
  requested: MjolnirExecOptions["backend"] | undefined,
  decision: RouteDecision,
  options: RunRoutedOptions,
): string {
  if (requested === undefined) return decision.backend;
  if (requested === "worker") return options.workerBackendId;
  if (requested === "container") return options.containerBackendId;
  return requested;
}
