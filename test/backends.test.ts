import { ContainerBackend } from "@cloudflare/computer/backends/container";
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import { describe, expect, it } from "vitest";

import { assembleMjolnir, type DefaultShellModules } from "../src/assemble.js";
import type { PackageBucket } from "../src/node/r2.js";
import type { CreateMjolnirOptions } from "../src/types.js";

const packages: PackageBucket = {
  get: async () => null,
  put: async () => undefined,
  head: async () => null,
};

const modules: DefaultShellModules = {
  curl: { "feature-curl.js": { js: "export {};" } },
  jq: { "feature-jq.js": { js: "export {};" } },
  python: { "feature-python.js": { js: "export {};" } },
  core: { "shell.js": { js: "export class ShellWorker { extraCommands() { return []; } }" } },
};

describe("installed shell modules", () => {
  it("still exposes the extraCommands hook gh subclasses", async () => {
    const core = (await import("@cloudflare/computer/shell/core")).default as Record<
      string,
      { js: string }
    >;
    expect(core["shell.js"]?.js).toContain("extraCommands");
    const curl = (await import("@cloudflare/computer/shell/curl")).default as Record<
      string,
      { js: string }
    >;
    expect(typeof Object.values(curl)[0]?.js).toBe("string");
  });
});

describe("public computer backends", () => {
  it("accepts the assembled options", () => {
    const options: CreateMjolnirOptions = {
      storage: {
        get: async () => undefined,
        put: async (_key, value) => value,
        delete: async () => true,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      ctx: { exports: { WorkspaceServiceProxy: () => ({}) } },
      loader: { get: () => ({ getEntrypoint: () => ({}) }) },
      host: { binding: "MjolnirAgent", id: "abc" },
      container: () => ({
        getWorkspaceContainer: async () => ({
          status: async () => ({ running: false }),
          setInactivityTimeout: async () => {},
        }),
      }),
      getWorkspace: async () => ({}),
      gh: { wasmURL: "https://example.invalid/gh.wasm" },
      packages,
    };
    const plan = assembleMjolnir(options, modules);
    const shell = new WorkerShellBackend({
      loader: plan.shell.loader as ConstructorParameters<typeof WorkerShellBackend>[0]["loader"],
      workspace: plan.shell.workspace,
      ctx: plan.shell.ctx,
      id: plan.shell.id,
      egress: plan.shell.egress,
      commands: plan.shell.commands,
    });
    const container = new ContainerBackend({
      container: plan.container.container,
      workspace: plan.container.workspace,
      id: plan.container.id,
      egress: plan.container.egress,
    });
    expect(shell.id).toBe("worker-shell");
    expect(container.id).toBe("container-shell");
    expect(shell.type).toBe("worker-shell");
    expect(container.type).toBe("cloudflare-container");
  });
});
