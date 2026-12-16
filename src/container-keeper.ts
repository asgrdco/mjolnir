import type { ContainerActivity, ContainerAlarmOutcome } from "./types.js";

/** How long a container stays up after the last command it ran. */
export const DEFAULT_CONTAINER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

const STATE_KEY = "mjolnir:container-idle";

export interface ContainerKeeperOptions {
  timeoutMs: number;
  now: () => number;
  activity: ContainerActivity;
  storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<boolean | void>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

interface IdleState {
  deadline: number;
}

/**
 * Keeps one container for `timeoutMs` after the last command that needed
 * it. A later command inside that window reuses the running container and
 * pushes the deadline out. When the deadline passes, the alarm destroys
 * the container.
 *
 * The alarm is cleared while a container command is in flight so a long
 * command is not torn down by the previous deadline. The platform
 * inactivity timeout is set to the same duration as a backstop for when
 * the durable object sleeps.
 */
export class ContainerKeeper {
  readonly timeoutMs: number;
  readonly #now: () => number;
  readonly #activity: ContainerActivity;
  readonly #storage: ContainerKeeperOptions["storage"];
  #inFlight = 0;

  constructor(options: ContainerKeeperOptions) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) {
      throw new Error("mjolnir: containerIdleTimeoutMs must be a non-negative finite number");
    }
    this.timeoutMs = options.timeoutMs;
    this.#now = options.now;
    this.#activity = options.activity;
    this.#storage = options.storage;
  }

  /**
   * Call before a command that needs the container.
   * Destroys a container whose idle window has already elapsed so the
   * next launch is a fresh one.
   */
  async beforeCommand(): Promise<"reuse" | "start"> {
    this.#inFlight += 1;
    await this.#cancelAlarm();
    const running = await this.#running();
    const state = await this.#read();
    const now = this.#now();
    if (running && state !== null && state.deadline > now) {
      await this.#activity.setInactivityTimeout(this.timeoutMs);
      return "reuse";
    }
    if (running) {
      await this.#activity.destroy("mjolnir idle timeout");
      await this.#clear();
    }
    return "start";
  }

  /** Call after the container command settles, including when it fails. */
  async afterCommand(): Promise<void> {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    if (!(await this.#running())) {
      await this.#clear();
      await this.#cancelAlarm();
      return;
    }
    const deadline = this.#now() + this.timeoutMs;
    await this.#storage.put(STATE_KEY, { deadline } satisfies IdleState);
    await this.#storage.setAlarm(deadline);
    await this.#activity.setInactivityTimeout(this.timeoutMs);
  }

  /**
   * Durable object `alarm()` handler. Destroys the container when the
   * stored deadline has passed and no container command is running.
   */
  async onAlarm(): Promise<ContainerAlarmOutcome> {
    if (this.#inFlight > 0) return "busy";
    const state = await this.#read();
    if (state === null) return "idle";
    const now = this.#now();
    if (now < state.deadline) {
      await this.#storage.setAlarm(state.deadline);
      return "rescheduled";
    }
    if (await this.#running()) {
      await this.#activity.destroy("mjolnir idle timeout");
    }
    await this.#clear();
    await this.#cancelAlarm();
    return "destroyed";
  }

  async #running(): Promise<boolean> {
    const status = await this.#activity.status();
    return status.running;
  }

  async #read(): Promise<IdleState | null> {
    const value = await this.#storage.get(STATE_KEY);
    if (!value || typeof value !== "object") return null;
    const deadline = (value as { deadline?: unknown }).deadline;
    return typeof deadline === "number" ? { deadline } : null;
  }

  async #clear(): Promise<void> {
    await this.#storage.delete(STATE_KEY);
  }

  async #cancelAlarm(): Promise<void> {
    try {
      await this.#storage.deleteAlarm();
    } catch {
      // No alarm was set.
    }
  }
}
