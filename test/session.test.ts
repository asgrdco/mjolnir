import { describe, expect, it } from "vitest";

import { buildWorkerCommands } from "../src/commands.js";
import { ContainerKeeper } from "../src/container-keeper.js";
import { runRoutedCommand } from "../src/run.js";
import type { ContainerActivity } from "../src/types.js";

function session() {
  let now = 10_000;
  let running = false;
  let state: { deadline: number } | null = null;
  const destroyed: string[] = [];
  const calls: Array<{ backend?: string; command: string; env?: Record<string, string> }> = [];
  const activity: ContainerActivity = {
    async status() {
      return { running };
    },
    async setInactivityTimeout() {},
    async destroy(reason) {
      destroyed.push(reason);
      running = false;
    },
  };
  const keeper = new ContainerKeeper({
    timeoutMs: 5_000,
    now: () => now,
    activity,
    storage: {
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
      async setAlarm() {},
      async deleteAlarm() {},
    },
  });
  const workerCommands = buildWorkerCommands();
  const runtime = {
    async exec(
      command: string,
      options: { backend?: string; env?: Record<string, string> },
    ) {
      calls.push({ backend: options.backend, command, env: options.env });
      if (options.backend === "container-shell") running = true;
      return { stdout: `ran:${command}`, stderr: "", exitCode: 0 };
    },
  };
  async function exec(command: string, env?: Record<string, string>) {
    return runRoutedCommand({
      command,
      workerCommands,
      workerBackendId: "worker-shell",
      containerBackendId: "container-shell",
      env,
      keeper,
      runtime,
    });
  }
  return {
    exec,
    calls,
    destroyed,
    running: () => running,
    advance(ms: number) {
      now += ms;
    },
    alarm: () => keeper.onAlarm(),
  };
}

describe("routed exec", () => {
  it("keeps worker commands off the container and sends mixed scripts there as one call", async () => {
    const box = session();
    const listed = await box.exec("ls /workspace | jq .");
    expect(listed.backend).toBe("worker-shell");
    expect(listed.container).toBeUndefined();
    expect(box.running()).toBe(false);

    const mixed = await box.exec("echo hi > /workspace/note.txt && make test");
    expect(mixed).toMatchObject({
      backend: "container-shell",
      container: "start",
      decision: { reason: "unsupported-command", unsupported: ["make"] },
    });
    expect(box.calls.map((call) => call.backend)).toEqual(["worker-shell", "container-shell"]);
    expect(box.calls[1]?.command).toBe("echo hi > /workspace/note.txt && make test");
    expect(box.running()).toBe(true);
  });

  it("reuses the container, resets the idle window, and destroys it when the window expires", async () => {
    const box = session();
    expect((await box.exec("make install")).container).toBe("start");
    box.advance(1_000);
    expect((await box.exec("make test")).container).toBe("reuse");
    expect(box.destroyed).toEqual([]);

    box.advance(5_000);
    expect(await box.alarm()).toBe("destroyed");
    expect(box.destroyed).toEqual(["mjolnir idle timeout"]);
    expect(box.running()).toBe(false);

    expect((await box.exec("make test")).container).toBe("start");
    expect(box.calls.filter((call) => call.backend === "container-shell")).toHaveLength(3);
  });

  it("passes env through on both backends and does not start a container for git", async () => {
    const box = session();
    await box.exec("git status", { GH_TOKEN: "token" });
    await box.exec("gh api user", { GH_TOKEN: "token" });
    expect(box.calls.every((call) => call.backend === "worker-shell")).toBe(true);
    expect(box.calls.every((call) => call.env?.GH_TOKEN === "token")).toBe(true);
    expect(box.running()).toBe(false);
  });

  it("leaves a worker file-producing command and a later container command as separate execs", async () => {
    const box = session();
    await box.exec("echo hello > /workspace/hello.txt");
    await box.exec("make test -- hello.txt");
    expect(box.calls.map((call) => call.backend)).toEqual(["worker-shell", "container-shell"]);
  });
});
