import { describe, expect, it } from "vitest";

import { ContainerKeeper } from "../src/container-keeper.js";
import type { ContainerActivity } from "../src/types.js";

function fake(timeoutMs = 5_000) {
  let now = 1_000_000;
  let running = false;
  let state: { deadline: number } | null = null;
  const destroyed: string[] = [];
  const timeouts: number[] = [];
  const alarms: number[] = [];
  let cancelled = 0;
  const activity: ContainerActivity = {
    async status() {
      return { running };
    },
    async setInactivityTimeout(durationMs) {
      timeouts.push(durationMs);
    },
    async destroy(reason) {
      destroyed.push(reason);
      running = false;
    },
  };
  const storage = {
    async get() {
      return state;
    },
    async put(_key: string, value: unknown) {
      state = value as { deadline: number };
      return value;
    },
    async delete() {
      state = null;
      return true;
    },
    async setAlarm(at: number | Date) {
      alarms.push(typeof at === "number" ? at : at.getTime());
    },
    async deleteAlarm() {
      cancelled += 1;
    },
  };
  const keeper = new ContainerKeeper({ timeoutMs, now: () => now, activity, storage });
  return {
    keeper,
    activity,
    destroyed,
    timeouts,
    alarms,
    cancelled: () => cancelled,
    deadline: () => state?.deadline,
    setRunning(value: boolean) {
      running = value;
    },
    running: () => running,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe("ContainerKeeper", () => {
  it("starts when nothing is running, then reuses until the deadline and resets it", async () => {
    const box = fake(5_000);
    expect(await box.keeper.beforeCommand()).toBe("start");
    expect(box.destroyed).toEqual([]);
    box.setRunning(true);
    await box.keeper.afterCommand();
    expect(box.deadline()).toBe(box.now() + 5_000);
    expect(box.timeouts).toEqual([5_000]);
    expect(box.alarms).toEqual([box.now() + 5_000]);

    box.advance(1_000);
    expect(await box.keeper.beforeCommand()).toBe("reuse");
    expect(box.destroyed).toEqual([]);
    expect(box.timeouts).toEqual([5_000, 5_000]);
    await box.keeper.afterCommand();
    expect(box.deadline()).toBe(box.now() + 5_000);
    expect(box.alarms.at(-1)).toBe(box.now() + 5_000);
  });

  it("destroys on the alarm once the deadline has passed", async () => {
    const box = fake(5_000);
    expect(await box.keeper.beforeCommand()).toBe("start");
    box.setRunning(true);
    await box.keeper.afterCommand();
    box.advance(5_000);
    expect(await box.keeper.onAlarm()).toBe("destroyed");
    expect(box.destroyed).toEqual(["mjolnir idle timeout"]);
    expect(box.running()).toBe(false);
    expect(box.deadline()).toBeUndefined();
  });

  it("destroys a still-running container whose window elapsed before the alarm", async () => {
    const box = fake(5_000);
    expect(await box.keeper.beforeCommand()).toBe("start");
    box.setRunning(true);
    await box.keeper.afterCommand();
    box.advance(5_001);
    expect(await box.keeper.beforeCommand()).toBe("start");
    expect(box.destroyed).toEqual(["mjolnir idle timeout"]);
    expect(box.running()).toBe(false);
  });

  it("does not destroy while a container command is in flight, then reschedules", async () => {
    const box = fake(5_000);
    expect(await box.keeper.beforeCommand()).toBe("start");
    box.setRunning(true);
    await box.keeper.afterCommand();
    expect(await box.keeper.beforeCommand()).toBe("reuse");
    box.advance(10_000);
    expect(await box.keeper.onAlarm()).toBe("busy");
    expect(box.destroyed).toEqual([]);
    await box.keeper.afterCommand();
    expect(box.deadline()).toBe(box.now() + 5_000);
    expect(await box.keeper.onAlarm()).toBe("rescheduled");
    expect(box.destroyed).toEqual([]);
  });

  it("clears the deadline when the container never came up", async () => {
    const box = fake(1_000);
    expect(await box.keeper.beforeCommand()).toBe("start");
    await box.keeper.afterCommand();
    expect(box.deadline()).toBeUndefined();
    expect(box.alarms).toEqual([]);
    expect(await box.keeper.onAlarm()).toBe("idle");
  });

  it("rejects a negative timeout", () => {
    expect(() => fake(-1)).toThrow(/containerIdleTimeoutMs/);
  });
});
