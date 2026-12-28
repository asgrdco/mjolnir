import { describe, expect, it } from "vitest";

import { assembleMjolnir, type DefaultShellModules } from "../src/assemble.js";
import { DEFAULT_CONTAINER_IDLE_TIMEOUT_MS } from "../src/container-keeper.js";
import type { PackageBucket } from "../src/node/r2.js";
import type { CreateMjolnirOptions } from "../src/types.js";

const packages: PackageBucket = {
  get: async () => null,
  put: async () => undefined,
  head: async () => null,
};

const modules: DefaultShellModules = {
  curl: { "feature-curl.js": { js: "export const curl = true;" } },
  jq: { "feature-jq.js": { js: "export const jq = true;" } },
  python: { "feature-python.js": { js: "export const python = true;" } },
  core: {
    "shell.js": {
      js: "export class ShellWorker { extraCommands() { return []; } }\nthis.extraCommands(ws);\n",
    },
  },
};

function options(overrides: Partial<CreateMjolnirOptions> = {}): CreateMjolnirOptions {
  return {
    storage: storage(),
    ctx: {},
    loader: {},
    host: { binding: "MjolnirAgent", id: "id-1", name: "one" },
    container: () => ({
      getWorkspaceContainer: async () => ({
        status: async () => ({ running: false }),
        setInactivityTimeout: async () => {},
      }),
    }),
    getWorkspace: async () => ({}),
    gh: { wasmURL: "https://example.invalid/gh.wasm" },
    packages,
    ...overrides,
  };
}

function storage(): CreateMjolnirOptions["storage"] {
  return {
    get: async () => undefined,
    put: async (_key, value) => value,
    delete: async () => true,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  };
}

function keys(plan: ReturnType<typeof assembleMjolnir>): string[] {
  return plan.shell.commands.flatMap((group) => Object.keys(group));
}

describe("assembleMjolnir", () => {
  it("applies defaults: direct egress, the five-minute idle timeout, and git/curl/jq/python/gh", () => {
    const plan = assembleMjolnir(options(), modules);
    expect(plan.timeoutMs).toBe(DEFAULT_CONTAINER_IDLE_TIMEOUT_MS);
    expect(plan.shell.egress).toEqual({ mode: "direct" });
    expect(plan.container.egress).toEqual({ mode: "direct" });
    expect(plan.shell.id).toBe("worker-shell");
    expect(plan.container.id).toBe("container-shell");
    expect(plan.shell.workspace).toEqual({ binding: "MjolnirAgent", id: "id-1", name: "one" });
    expect(keys(plan)).toEqual(
      expect.arrayContaining([
        "feature-curl.js",
        "feature-jq.js",
        "feature-python.js",
        "shell.js",
        "shell-base.js",
        "gh-bootstrap.js",
        "mjolnir-user-commands.js",
        "node-commands.js",
      ]),
    );
    const shell = plan.shell.commands.find((group) => group["shell.js"])?.["shell.js"]?.js ?? "";
    expect(shell).toContain("ghCommand(this.env)");
    expect(shell).toContain("nodeCommands(this.env");
    expect(shell).toContain("shell-base.js");
    expect(plan.workspace.mounts).toHaveProperty(["/workspace/node_modules"]);
    const bootstrap = plan.shell.commands.find((group) => group["gh-bootstrap.js"])?.["gh-bootstrap.js"]?.js ?? "";
    expect(bootstrap).toContain("MJOLNIR.runGh");
    expect(bootstrap).not.toContain("WebAssembly.compile");
    expect(plan.gh).toEqual({
      enabled: true,
      wasmURL: "https://example.invalid/gh.wasm",
      wasmExecSource: undefined,
    });
    for (const name of ["git", "curl", "jq", "python", "python3", "gh", "cat"]) {
      expect(plan.workerCommands.has(name), name).toBe(true);
    }
    for (const name of ["npm", "npx", "node", "tsc", "astro"]) expect(plan.workerCommands.has(name), name).toBe(true);
  });

  it("requires the R2 package bucket when node commands stay on the worker", () => {
    expect(() => assembleMjolnir(options({ packages: undefined }), modules)).toThrow(/packages/);
    const plan = assembleMjolnir(options({ node: false, packages: undefined }), modules);
    expect(plan.workerCommands.has("npm")).toBe(false);
    expect(plan.node.enabled).toBe(false);
    expect(plan.workspace.mounts).not.toHaveProperty(["/workspace/node_modules"]);
  });

  it("requires a wasm URL when gh is enabled", () => {
    expect(() => assembleMjolnir(options({ gh: {} }), modules)).toThrow(/gh\.wasmURL/);
    expect(() => assembleMjolnir(options({ gh: undefined }), modules)).toThrow(/gh\.wasmURL/);
  });

  it("drops features on remove, and lets worker names and added groups override", () => {
    const plan = assembleMjolnir(
      options({
        gh: false,
        commands: {
          remove: ["python", "curl"],
          worker: ["ffmpeg"],
          add: [
            {
              "mjolnir-user-commands.js": {
                js: "export function extraCommands() { return [{ name: 'ffmpeg', async execute() { return { stdout: '', stderr: '', exitCode: 0 }; } }]; }",
              },
            },
          ],
          override: {
            jq: { "custom-jq.js": { js: "export const custom = true;" } },
          },
        },
        containerIdleTimeoutMs: 30_000,
        shell: { id: "shell", egress: { mode: "none" } },
        containerOptions: { id: "box", instance: "standard-2", name: "app" },
        egress: { mode: "http-gateway", gateway: {} as never, revision: "1" },
        env: { GH_TOKEN: "secret" },
      }),
      modules,
    );
    expect(keys(plan)).not.toContain("feature-curl.js");
    expect(keys(plan)).not.toContain("feature-python.js");
    expect(keys(plan)).not.toContain("feature-jq.js");
    expect(keys(plan)).toContain("custom-jq.js");
    expect(keys(plan)).not.toContain("gh-bootstrap.js");
    const shell = plan.shell.commands.find((group) => "shell.js" in group)?.["shell.js"]?.js ?? "";
    expect(shell).not.toContain("ghCommand()");
    const user = plan.shell.commands.filter((group) => "mjolnir-user-commands.js" in group);
    expect(user.at(-1)?.["mjolnir-user-commands.js"]?.js).toContain("ffmpeg");
    expect(plan.workerCommands.has("python")).toBe(false);
    expect(plan.workerCommands.has("python3")).toBe(false);
    expect(plan.workerCommands.has("curl")).toBe(false);
    expect(plan.workerCommands.has("gh")).toBe(false);
    expect(plan.workerCommands.has("jq")).toBe(true);
    expect(plan.workerCommands.has("ffmpeg")).toBe(true);
    expect(plan.timeoutMs).toBe(30_000);
    expect(plan.shell.id).toBe("shell");
    expect(plan.shell.egress).toEqual({ mode: "none" });
    expect(plan.container.id).toBe("box");
    expect(plan.container.instance).toBe("standard-2");
    expect(plan.container.egress).toEqual({ mode: "http-gateway", gateway: {}, revision: "1" });
    expect(plan.env).toEqual({ GH_TOKEN: "secret" });
  });

  it("rejects two backends with the same id", () => {
    expect(() =>
      assembleMjolnir(options({ shell: { id: "same" }, containerOptions: { id: "same" } }), modules),
    ).toThrow(/must be different/);
  });
});
