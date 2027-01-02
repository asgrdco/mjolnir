/**
 * Shared fallback-event helpers. The shell worker bundle imports this
 * file, so it must stay free of Durable Object storage and host-only APIs.
 */

export const FALLBACK_EVENT_TYPE = "mjolnir.fallback" as const;

export const FLAGGED_RUNS_KEY = "mjolnir:flagged-runs";
export const RUN_KEY_PREFIX = "mjolnir:run:";

/** Keep the flagged-run index bounded so one workspace cannot grow without limit. */
export const FLAGGED_RUN_LIMIT = 1000;

export interface FallbackEventInput {
  command: string;
  handler: string;
  reason: string;
  detail?: string;
}

export interface FallbackEvent extends FallbackEventInput {
  type: typeof FALLBACK_EVENT_TYPE;
  runId: string;
  at: number;
}

export interface StoredRun {
  runId: string;
  command: string;
  flagged: boolean;
  fallbacks: FallbackEvent[];
  backend: string;
  startedAt: number;
  finishedAt: number;
  exitCode: number;
  /** `@cloudflare/computer` runtime exec ids observed during this run. */
  execIds: string[];
}

export interface FlaggedRunIndex {
  ids: string[];
}

export interface FallbackBinding {
  recordFallback?(event: FallbackEventInput): Promise<void> | void;
}

/** One console / stderr line. Matches the Biome and astro fallback wording. */
export function fallbackLogLine(command: string, reason: string): string {
  return `mjolnir: ${command} falling back to the container: ${reason}`;
}

export function runStorageKey(runId: string): string {
  return `${RUN_KEY_PREFIX}${runId}`;
}

export function isFallbackEvent(value: unknown): value is FallbackEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as FallbackEvent;
  return (
    event.type === FALLBACK_EVENT_TYPE &&
    typeof event.runId === "string" &&
    typeof event.command === "string" &&
    typeof event.handler === "string" &&
    typeof event.reason === "string" &&
    typeof event.at === "number"
  );
}

export function isStoredRun(value: unknown): value is StoredRun {
  if (!value || typeof value !== "object") return false;
  const run = value as StoredRun;
  return (
    typeof run.runId === "string" &&
    typeof run.command === "string" &&
    typeof run.flagged === "boolean" &&
    Array.isArray(run.fallbacks) &&
    typeof run.backend === "string" &&
    typeof run.startedAt === "number" &&
    typeof run.finishedAt === "number" &&
    typeof run.exitCode === "number" &&
    Array.isArray(run.execIds)
  );
}

export function isFlaggedRunIndex(value: unknown): value is FlaggedRunIndex {
  if (!value || typeof value !== "object") return false;
  return Array.isArray((value as FlaggedRunIndex).ids);
}

/**
 * Record a fallback and return the stderr prefix line.
 * Host `recordFallback` logs; unit tests without that method log here.
 */
export async function noteFallback(
  binding: FallbackBinding | undefined,
  input: FallbackEventInput,
): Promise<string> {
  const line = fallbackLogLine(input.command, input.reason);
  if (binding?.recordFallback) await binding.recordFallback(input);
  else console.warn(line);
  return line;
}

export function withFallbackStderr(line: string, stderr: string): string {
  return stderr ? `${line}\n${stderr}` : `${line}\n`;
}
