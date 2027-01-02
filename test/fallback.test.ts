import { InMemoryFs } from "just-bash";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildWorkerCommands } from "../src/commands.js";
import { ContainerKeeper } from "../src/container-keeper.js";
import { FallbackRecorder } from "../src/fallback.js";
import { fallbackLogLine, FLAGGED_RUNS_KEY, runStorageKey } from "../src/fallback-event.js";
import { nodeCommand, npmCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import { MjolnirRouter } from "../src/node/router.js";
import { tscCommand } from "../src/node/tsc-command.js";
import { runRoutedCommand } from "../src/run.js";
import type { ContainerActivity } from "../src/types.js";
import { memoryBucket } from "./memory-bucket.js";
import { workspaceWithTypescript } from "./tsc-fs.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function memoryStorage() {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key: string) {
      return data.get(key);
    },
    async put(key: string, value: unknown) {
      data.set(key, value);
      return value;
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

function keeper(storage: ReturnType<typeof memoryStorage>) {
  const activity: ContainerActivity = {
    async status() {
      return { running: false };
    },
    async setInactivityTimeout() {},
    async destroy() {},
  };
  return new ContainerKeeper({
    timeoutMs: 5_000,
    now: () => 10_000,
    activity,
    storage,
  });
}

async function routed(
  command: string,
  recorder: FallbackRecorder,
  storage: ReturnType<typeof memoryStorage>,
  execOptions?: { backend?: "worker" | "container" },
) {
  return recorder.run(command, undefined, async (run, created) => {
    const result = await runRoutedCommand({
      command,
      execOptions,
      workerCommands: buildWorkerCommands(),
      workerBackendId: "worker-shell",
      containerBackendId: "container-shell",
      keeper: keeper(storage),
      runtime: {
        async exec(script, options) {
          return { stdout: `ran:${script}`, stderr: "", exitCode: 0, execId: `exec:${options.backend}` };
        },
      },
      nested: !created,
      runId: run.runId,
      recordFallback: (event) => recorder.record({ ...event, runId: event.runId ?? run.runId }),
      noteExecId: (execId) => recorder.noteExecId(execId),
      snapshot: () => recorder.snapshot(),
    });
    if (created) await recorder.persist({ backend: result.backend, exitCode: result.exitCode });
    return result;
  });
}

function binding(calls: string[], events: Array<{ command: string; handler: string; reason: string }>): MjolnirNodeBinding {
  return {
    decide: async (command) => {
      const { decideBackend } = await import("../src/routing.js");
      return decideBackend(command, buildWorkerCommands());
    },
    exec: async (command, options) => {
      calls.push(`${options.backend}:${command}`);
      return { stdout: "container\n", stderr: "", exitCode: 0 };
    },
    runNode: async () => {
      throw new Error("worker should not start");
    },
    setManifest: async () => undefined,
    recordFallback: async (event) => {
      events.push(event);
      console.warn(fallbackLogLine(event.command, event.reason));
    },
  };
}

describe("fallback events", () => {
  it("does not flag a run that stays on the worker", async () => {
    const storage = memoryStorage();
    const recorder = new FallbackRecorder({ storage, now: () => 50 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await routed("echo hi", recorder, storage);
    expect(result.flagged).toBe(false);
    expect(result.fallbacks).toEqual([]);
    expect(result.backend).toBe("worker-shell");
    expect(warn).not.toHaveBeenCalled();
    expect(await recorder.getRun(result.runId)).toBeNull();
    expect(await recorder.listFlaggedRuns()).toEqual([]);
  });

  it("flags router unsupported-command, dynamic-command, and parse-error", async () => {
    const storage = memoryStorage();
    const recorder = new FallbackRecorder({ storage, now: () => 50 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const unsupported = await routed("make test", recorder, storage);
    expect(unsupported.flagged).toBe(true);
    expect(unsupported.fallbacks[0]).toMatchObject({
      type: "mjolnir.fallback",
      handler: "router",
      reason: "unsupported-command: make",
      command: "make test",
    });
    expect(warn).toHaveBeenCalledWith(fallbackLogLine("make test", "unsupported-command: make"));

    const dynamic = await routed("$cmd install", recorder, storage);
    expect(dynamic.fallbacks[0]?.reason).toMatch(/^dynamic-command:/);

    const parsed = await routed("echo 'unterminated", recorder, storage);
    expect(parsed.fallbacks[0]?.reason).toMatch(/^parse-error:/);

    const flagged = await recorder.listFlaggedRuns();
    expect(flagged.map((run) => run.command)).toEqual(["make test", "$cmd install", "echo 'unterminated"]);
    expect(storage.data.get(FLAGGED_RUNS_KEY)).toEqual({ ids: flagged.map((run) => run.runId) });
    expect(storage.data.get(runStorageKey(unsupported.runId))).toMatchObject({ flagged: true });
  });

  it("flags a forced container backend override", async () => {
    const storage = memoryStorage();
    const recorder = new FallbackRecorder({ storage, now: () => 50 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await routed("echo hi", recorder, storage, { backend: "container" });
    expect(result.flagged).toBe(true);
    expect(result.fallbacks[0]).toMatchObject({
      handler: "exec",
      reason: "backend override: container",
    });
  });

  it("logs and records tsc fallback reasons", async () => {
    const events: Array<{ command: string; handler: string; reason: string }> = [];
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fs } = await workspaceWithTypescript(
      {
        "/workspace/tsconfig.json": JSON.stringify({ watchOptions: { watchFile: "fixed" } }),
      },
      { lib: false },
    );

    const watch = await tscCommand(["--watch"], { fs, cwd: "/workspace", env: {} }, {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls, events) },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(watch.stderr).not.toContain("falling back to the container");
    expect(events.at(-1)).toMatchObject({ handler: "tsc", reason: "unsupported flag --watch" });
    expect(warn).toHaveBeenCalledWith(fallbackLogLine("tsc", "unsupported flag --watch"));

    await fs.rm("/workspace/node_modules/typescript/lib/_tsc.js");
    const missing = await tscCommand(["--version"], { fs, cwd: "/workspace", env: {} }, {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls, events) },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(missing.stderr).not.toContain("falling back to the container");
    expect(events.at(-1)?.reason).toMatch(/no JavaScript compiler/);

    const { fs: withCompiler } = await workspaceWithTypescript(
      { "/workspace/tsconfig.json": JSON.stringify({ watchOptions: { watchFile: "fixed" } }) },
      { lib: false },
    );
    const project = await tscCommand(["--noEmit"], { fs: withCompiler, cwd: "/workspace", env: {} }, {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls, events) },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(project.stderr).not.toContain("falling back to the container");
    expect(events.at(-1)?.reason).toContain("watchOptions");
    expect(warn).toHaveBeenCalled();
  });

  it("logs and records node graph fallbacks", async () => {
    const events: Array<{ command: string; handler: string; reason: string }> = [];
    const calls: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fs = new InMemoryFs({ "/workspace/sync.js": 'require("fs").readFileSync("/workspace/sync.js");\n' });
    const result = await nodeCommand(["sync.js"], { fs, cwd: "/workspace", env: {} }, {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls, events) },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(calls).toEqual(["container:'node' 'sync.js'"]);
    expect(result.stderr).not.toContain("falling back to the container");
    expect(events[0]).toMatchObject({ handler: "node", command: "node" });
    expect(events[0]?.reason).toMatch(/sync-fs/);
  });

  it("logs and records npm run container handoff", async () => {
    const events: Array<{ command: string; handler: string; reason: string }> = [];
    const calls: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fs = new InMemoryFs({
      "/workspace/package.json": JSON.stringify({ name: "app", scripts: { build: "make build" } }),
    });
    const result = await npmCommand(["run", "build"], {
      fs,
      cwd: "/workspace",
      env: {},
      exec: async () => {
        throw new Error("worker");
      },
    }, {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls, events) },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: buildWorkerCommands(),
    });
    expect(calls[0]).toMatch(/^container:/);
    expect(result.stderr).not.toContain("falling back to the container");
    expect(events[0]).toMatchObject({ handler: "npm-run", command: "npm run build" });
    expect(events[0]?.reason).toContain("unsupported-command: make");
  });

  it("falls gh.wasm failures back to the container with a recorded reason", async () => {
    const events: Array<{ command: string; handler: string; reason: string }> = [];
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const router = new MjolnirRouter({
      workerCommands: buildWorkerCommands(),
      workerBackendId: "worker-shell",
      containerBackendId: "container-shell",
      exec: async (command, options) => {
        calls.push(`${options.backend}:${command}`);
        return { stdout: "container-gh\n", stderr: "", exitCode: 0 };
      },
      recordFallback: async (event) => {
        events.push(event);
        console.warn(fallbackLogLine(event.command, event.reason));
      },
      loader: {
        get() {
          throw new Error("loader should not run");
        },
      },
      holder: { version: "0", manifest: null, loaded: true },
      storage: { get: async () => undefined, put: async () => undefined },
      durableObjectId: "do-1",
      gh: {
        wasmURL: "https://cdn.example/gh.wasm",
        fetch: async () => new Response("nope", { status: 503 }),
      },
    });
    const result = await router.runGh({ args: ["api", "user"], cwd: "/workspace", env: {} });
    expect(calls).toEqual(["container:'gh' 'api' 'user'"]);
    expect(result.stdout).toBe("container-gh\n");
    expect(result.stderr).toBe("");
    expect(events[0]).toMatchObject({ handler: "gh", command: "gh" });
    expect(events[0]?.reason).toMatch(/503|gh\.wasm/);
    expect(warn).toHaveBeenCalled();
  });

  it("invokes onFallback for each event", async () => {
    const storage = memoryStorage();
    const seen: string[] = [];
    const recorder = new FallbackRecorder({
      storage,
      now: () => 9,
      onFallback: (event) => {
        seen.push(event.reason);
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await routed("make test", recorder, storage);
    expect(seen).toEqual(["unsupported-command: make"]);
  });

  it("keeps concurrent top-level execs on separate runs", async () => {
    const storage = memoryStorage();
    const recorder = new FallbackRecorder({ storage, now: () => 50 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = recorder.run("npm test", undefined, async (run) => {
      await gate;
      return run.runId;
    });
    const second = await routed("make build", recorder, storage);
    release();
    const firstId = await first;
    expect(second.runId).not.toBe(firstId);
    expect(second.flagged).toBe(true);
    expect(second.fallbacks[0]?.runId).toBe(second.runId);
    expect((await recorder.listFlaggedRuns()).map((run) => run.command)).toEqual(["make build"]);
  });

  it("does not abort the command when onFallback throws", async () => {
    const storage = memoryStorage();
    const recorder = new FallbackRecorder({
      storage,
      now: () => 9,
      onFallback: () => {
        throw new Error("webhook down");
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await routed("make test", recorder, storage);
    expect(result.exitCode).toBe(0);
    expect(result.flagged).toBe(true);
  });

  it("does not abort the command when persist fails", async () => {
    const storage = memoryStorage();
    storage.put = async () => {
      throw new Error("storage full");
    };
    const recorder = new FallbackRecorder({ storage, now: () => 9 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await routed("make test", recorder, storage);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ran:make test");
  });

  it("does not rerun gh on the container after the worker has started", async () => {
    const calls: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const router = new MjolnirRouter({
      workerCommands: buildWorkerCommands(),
      workerBackendId: "worker-shell",
      containerBackendId: "container-shell",
      exec: async (command, options) => {
        calls.push(`${options.backend}:${command}`);
        return { stdout: "container-gh\n", stderr: "", exitCode: 0 };
      },
      loader: {
        get() {
          return {
            getEntrypoint() {
              return {
                fetch: async () => {
                  throw new Error("gh worker crashed after start");
                },
              };
            },
          };
        },
      },
      holder: { version: "0", manifest: null, loaded: true },
      storage: { get: async () => undefined, put: async () => undefined },
      durableObjectId: "do-1",
      gh: {
        wasmURL: "https://cdn.example/gh.wasm",
        fetch: async () => new Response(new Uint8Array([0, 97, 115, 109]).buffer, { status: 200 }),
      },
    });
    const result = await router.runGh({ args: ["pr", "comment", "12"], cwd: "/workspace", env: {} });
    expect(calls).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("gh worker crashed after start");
  });
});
