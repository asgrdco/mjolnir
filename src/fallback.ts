import { AsyncLocalStorage } from "node:async_hooks";

import {
  FLAGGED_RUN_LIMIT,
  FLAGGED_RUNS_KEY,
  fallbackLogLine,
  isFlaggedRunIndex,
  isStoredRun,
  runStorageKey,
  type FallbackEvent,
  type FallbackEventInput,
  type FlaggedRunIndex,
  type StoredRun,
} from "./fallback-event.js";

export {
  FALLBACK_EVENT_TYPE,
  FLAGGED_RUN_LIMIT,
  FLAGGED_RUNS_KEY,
  fallbackLogLine,
  noteFallback,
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
 * The Durable Object is the host: shell commands RPC `recordFallback`
 * back here. AsyncLocalStorage covers host-side work; an in-flight stack
 * covers the RPC hop, which starts a new async context.
 */
export class FallbackRecorder {
  readonly #storage: FallbackStorage;
  readonly #now: () => number;
  readonly #onFallback?: (event: FallbackEvent) => void | Promise<void>;
  readonly #als = new AsyncLocalStorage<RunContext>();
  readonly #inflight: RunContext[] = [];

  constructor(options: FallbackRecorderOptions) {
    this.#storage = options.storage;
    this.#now = options.now ?? Date.now;
    this.#onFallback = options.onFallback;
  }

  current(): RunContext | undefined {
    return this.#als.getStore() ?? this.#inflight[this.#inflight.length - 1];
  }

  isNested(): boolean {
    return this.current() !== undefined;
  }

  async run<T>(command: string, body: (run: RunContext) => Promise<T>): Promise<T> {
    const existing = this.current();
    if (existing) return body(existing);
    const run: RunContext = {
      runId: crypto.randomUUID(),
      command,
      startedAt: this.#now(),
      fallbacks: [],
      execIds: [],
    };
    this.#inflight.push(run);
    try {
      return await this.#als.run(run, () => body(run));
    } finally {
      const index = this.#inflight.lastIndexOf(run);
      if (index >= 0) this.#inflight.splice(index, 1);
    }
  }

  noteExecId(execId: string | undefined): void {
    if (!execId) return;
    const run = this.current();
    if (!run || run.execIds.includes(execId)) return;
    run.execIds.push(execId);
  }

  async record(input: FallbackEventInput): Promise<FallbackEvent> {
    const run = this.current();
    const event: FallbackEvent = {
      type: "mjolnir.fallback",
      runId: run?.runId ?? "",
      command: input.command,
      handler: input.handler,
      reason: input.reason,
      at: this.#now(),
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    };
    console.warn(fallbackLogLine(input.command, input.reason));
    if (run) run.fallbacks.push(event);
    if (this.#onFallback) await this.#onFallback(event);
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
    if (!run) return null;
    const stored: StoredRun = {
      runId: run.runId,
      command: run.command,
      flagged: run.fallbacks.length > 0,
      fallbacks: [...run.fallbacks],
      backend: result.backend,
      startedAt: run.startedAt,
      finishedAt: this.#now(),
      exitCode: result.exitCode,
      execIds: [...run.execIds],
    };
    await this.#storage.put(runStorageKey(run.runId), stored);
    if (stored.flagged) await this.#rememberFlagged(run.runId);
    return stored;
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
    const trimmed = ids.length > FLAGGED_RUN_LIMIT ? ids.slice(ids.length - FLAGGED_RUN_LIMIT) : ids;
    await this.#storage.put(FLAGGED_RUNS_KEY, { ids: trimmed } satisfies FlaggedRunIndex);
  }

  async #readIndex(): Promise<FlaggedRunIndex> {
    const value = await this.#storage.get(FLAGGED_RUNS_KEY);
    return isFlaggedRunIndex(value) ? { ids: [...value.ids] } : { ids: [] };
  }
}
