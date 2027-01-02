import { ContainerKeeper } from "./container-keeper.js";
import { RUN_ID_ENV, type FallbackEvent } from "./fallback-event.js";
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
  ): Promise<{ stdout: string; stderr: string; exitCode: number; execId?: string }>;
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
  nested?: boolean;
  runId?: string;
  recordFallback?: (event: {
    command: string;
    handler: string;
    reason: string;
    detail?: string;
    runId?: string;
  }) => Promise<unknown>;
  noteExecId?: (execId: string | undefined) => void;
  snapshot?: () => {
    runId: string;
    fallbacks: FallbackEvent[];
    execIds: string[];
    flagged: boolean;
  };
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
  if (!options.nested && useContainer) {
    await options.recordFallback?.({
      ...routerFallback(options.command, options.execOptions?.backend, decision),
      runId: options.runId,
    });
  }
  let container: "reuse" | "start" | undefined;
  if (useContainer) container = await options.keeper.beforeCommand();
  try {
    const result = await options.runtime.exec(options.command, {
      backend,
      encoding: "utf8",
      cwd: options.execOptions?.cwd,
      env: {
        ...options.env,
        ...options.execOptions?.env,
        ...(options.runId ? { [RUN_ID_ENV]: options.runId } : {}),
      },
      stdin: options.execOptions?.stdin,
      timeoutMs: options.execOptions?.timeoutMs,
    });
    options.noteExecId?.(result.execId);
    const snap = options.snapshot?.() ?? { runId: "", fallbacks: [], execIds: [], flagged: false };
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      backend,
      decision,
      runId: snap.runId,
      flagged: snap.flagged,
      fallbacks: snap.fallbacks,
      execIds: snap.execIds,
      ...(container === undefined ? {} : { container }),
    };
  } finally {
    if (useContainer) await options.keeper.afterCommand();
  }
}

function routerFallback(
  command: string,
  requested: MjolnirExecOptions["backend"] | undefined,
  decision: RouteDecision,
): { command: string; handler: string; reason: string; detail?: string } {
  if (requested !== undefined && requested !== "worker" && decision.target === "worker") {
    return {
      command,
      handler: "exec",
      reason: `backend override: ${requested}`,
    };
  }
  if (decision.reason === "unsupported-command") {
    const names = decision.unsupported.join(", ") || "unknown";
    return {
      command,
      handler: "router",
      reason: `unsupported-command: ${names}`,
      detail: names,
    };
  }
  if (decision.reason === "dynamic-command") {
    return {
      command,
      handler: "router",
      reason: "dynamic-command: a command word or sourced script could not be resolved statically",
    };
  }
  if (decision.reason === "parse-error") {
    return {
      command,
      handler: "router",
      reason: "parse-error: just-bash could not parse the script",
    };
  }
  return {
    command,
    handler: "router",
    reason: `routed to the container (${decision.reason})`,
  };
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
