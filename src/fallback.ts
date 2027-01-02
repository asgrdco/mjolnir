import { AsyncLocalStorage } from "node:async_hooks";

import {
  COMMAND_STORE_LIMIT,
  FLAGGED_RUN_LIMIT,
  FLAGGED_RUNS_KEY,
  fallbackLogLine,
  isFlaggedRunIndex,
  isStoredRun,
  runStorageKey,
  truncateStored,
  type FallbackEvent,
  type FallbackEventInput,
  type FlaggedRunIndex,
  type StoredRun,
} from "./fallback-event.js";

export {
  COMMAND_STORE_LIMIT,
  FALLBACK_EVENT_TYPE,
  FLAGGED_RUN_LIMIT,
  FLAGGED_RUNS_KEY,
  RUN_ID_ENV,
  fallbackLogLine,
  noteFallback,
  runIdFromEnv,
  runStorageKey,
  withFallbackStderr,
  type FallbackBinding,
  type FallbackEvent,
  type FallbackEventInput,
  type FlaggedRunIndex,
  type StoredRun,
} from "./fallback-event.js";

export interface FallbackStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<boolean | void>;
}

export interface FallbackRecorderOptions {
  storage: FallbackStorage;
  now?: () => number;
  onFallback?: (event: FallbackEvent) => void | Promise<void>;
}

interface RunContext {
  runId: string;
  command: string;
  startedAt: number;
  fallbacks: FallbackEvent[];
  execIds: string[];
}

/**
 * Collects fallback events for one `mjolnir.exec`, including nested
 * container handoffs from the shell worker.
 *
 * Concurrent top-level execs stay separate: a call with no ALS context
 * and no runId starts a new run. Shell RPCs name the run explicitly.
 */
export class FallbackRecorder {
  readonly #storage: FallbackStorage;
  readonly #now: () => number;
  readonly #onFallback?: (event: FallbackEvent) => void | Promise<void>;
  readonly #als = new AsyncLocalStorage<RunContext>();
  readonly #runs = new Map<string, RunContext>();

  constructor(options: FallbackRecorderOptions) {
    this.#storage = options.storage;
    this.#now = options.now ?? Date.now;
    this.#onFallback = options.onFallback;
  }

  current(): RunContext | undefined {
    return this.#als.getStore();
  }

  inflight(runId: string | undefined): RunContext | undefined {
    return runId ? this.#runs.get(runId) : undefined;
  }

  async run<T>(
    command: string,
    requestedRunId: string | undefined,
    body: (run: RunContext, created: boolean) => Promise<T>,
  ): Promise<T> {
    const existing = this.inflight(requestedRunId) ?? this.#als.getStore();
    if (existing) return this.#als.run(existing, () => body(existing, false));
    const run: RunContext = {
      runId: crypto.randomUUID(),
      command,
      startedAt: this.#now(),
      fallbacks: [],
      execIds: [],
    };
    this.#runs.set(run.runId, run);
    try {
      return await this.#als.run(run, () => body(run, true));
    } finally {
      this.#runs.delete(run.runId);
    }
  }

  noteExecId(execId: string | undefined): void {
    if (!execId) return;
    const run = this.current();
    if (!run || run.execIds.includes(execId)) return;
    run.execIds.push(execId);
  }

  async record(input: FallbackEventInput): Promise<FallbackEvent> {
    const run = this.inflight(input.runId) ?? this.#als.getStore();
    const event: FallbackEvent = {
      type: "mjolnir.fallback",
      runId: run?.runId ?? input.runId ?? "",
      command: truncateStored(input.command),
      handler: input.handler,
      reason: input.reason,
      at: this.#now(),
      ...(input.detail === undefined ? {} : { detail: truncateStored(input.detail) }),
    };
    console.warn(fallbackLogLine(input.command, input.reason));
    if (run) run.fallbacks.push(event);
    if (this.#onFallback) {
      try {
        await this.#onFallback(event);
      } catch (error) {
        console.warn(`mjolnir: onFallback failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    return event;
  }

  snapshot(): { runId: string; fallbacks: FallbackEvent[]; execIds: string[]; flagged: boolean } {
    const run = this.current();
    const fallbacks = run ? [...run.fallbacks] : [];
    return {
      runId: run?.runId ?? "",
      fallbacks,
      execIds: run ? [...run.execIds] : [],
      flagged: fallbacks.length > 0,
    };
  }

  async persist(result: { backend: string; exitCode: number }): Promise<StoredRun | null> {
    const run = this.current();
    if (!run || run.fallbacks.length === 0) return null;
    const stored: StoredRun = {
      runId: run.runId,
      command: truncateStored(run.command, COMMAND_STORE_LIMIT),
      flagged: true,
      fallbacks: run.fallbacks.map((event) => ({
        ...event,
        command: truncateStored(event.command),
        ...(event.detail === undefined ? {} : { detail: truncateStored(event.detail) }),
      })),
      backend: result.backend,
      startedAt: run.startedAt,
      finishedAt: this.#now(),
      exitCode: result.exitCode,
      execIds: [...run.execIds],
    };
    try {
      await this.#storage.put(runStorageKey(run.runId), stored);
      await this.#rememberFlagged(run.runId);
      return stored;
    } catch (error) {
      console.warn(`mjolnir: failed to persist fallback run: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  async getRun(runId: string): Promise<StoredRun | null> {
    const value = await this.#storage.get(runStorageKey(runId));
    return isStoredRun(value) ? value : null;
  }

  async listFlaggedRuns(): Promise<StoredRun[]> {
    const index = await this.#readIndex();
    const runs: StoredRun[] = [];
    for (const id of index.ids) {
      const run = await this.getRun(id);
      if (run?.flagged) runs.push(run);
    }
    return runs;
  }

  async #rememberFlagged(runId: string): Promise<void> {
    const index = await this.#readIndex();
    const ids = index.ids.filter((id) => id !== runId);
    ids.push(runId);
    const overflow = ids.length > FLAGGED_RUN_LIMIT ? ids.slice(0, ids.length - FLAGGED_RUN_LIMIT) : [];
    const trimmed = overflow.length ? ids.slice(overflow.length) : ids;
    await this.#storage.put(FLAGGED_RUNS_KEY, { ids: trimmed } satisfies FlaggedRunIndex);
    for (const id of overflow) {
      try {
        await this.#storage.delete(runStorageKey(id));
      } catch (error) {
        console.warn(`mjolnir: failed to delete trimmed fallback run: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  async #readIndex(): Promise<FlaggedRunIndex> {
    const value = await this.#storage.get(FLAGGED_RUNS_KEY);
    return isFlaggedRunIndex(value) ? { ids: [...value.ids] } : { ids: [] };
  }
}
