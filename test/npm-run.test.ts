import { Bash, InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { buildWorkerCommands } from "../src/commands.js";
import { decideBackend } from "../src/routing.js";
import { routeScript } from "../src/node/npm-run.js";

const commands = buildWorkerCommands();

describe("npm run routing", () => {
  it("resolves a local bin to node and runs it on the worker", async () => {
    const fs = new InMemoryFs();
    const seen: string[][] = [];
    const bash = new Bash({
      fs,
      cwd: "/workspace",
      customCommands: [
        {
          name: "node",
          async execute(args) {
            seen.push(args);
            return { stdout: `node:${args.join(" ")}\n`, stderr: "", exitCode: 0 };
          },
        },
      ],
    });
    const result = await routeScript({
      script: "left-pad --width 4",
      cwd: "/workspace",
      env: { PATH: "/usr/bin", npm_lifecycle_event: "pad" },
      bins: new Map([["left-pad", { kind: "node", path: "/workspace/node_modules/left-pad/cli.js" }]]),
      decide: (script) => decideBackend(script, commands),
      execWorker: (script, env) => bash.exec(script, { cwd: "/workspace", env }),
      execContainer: async () => {
        throw new Error("container");
      },
    });
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(seen[0]?.[0]).toBe("/workspace/node_modules/left-pad/cli.js");
    expect(seen[0]).toContain("--width");
    expect(result.stdout).toContain("node:");
  });

  it("sends a script the worker cannot run back through the container", async () => {
    const container: string[] = [];
    const result = await routeScript({
      script: "echo hi && make build",
      cwd: "/workspace",
      env: { PATH: "/workspace/node_modules/.bin:/usr/bin", npm_lifecycle_event: "build" },
      bins: new Map(),
      decide: (script) => decideBackend(script, commands),
      execWorker: async () => {
        throw new Error("worker");
      },
      execContainer: async (script, env) => {
        container.push(script);
        expect(env.npm_lifecycle_event).toBe("build");
        expect(env.PATH?.startsWith("/workspace/node_modules/.bin")).toBe(true);
        return { stdout: "made\n", stderr: "", exitCode: 2 };
      },
    });
    expect(container).toEqual(["echo hi && make build"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("made\n");
  });

  it("keeps a script of worker commands on the worker, including node", async () => {
    let worker = "";
    const result = await routeScript({
      script: "echo ready && node build.js",
      cwd: "/workspace",
      env: {},
      bins: new Map(),
      decide: (script) => decideBackend(script, commands),
      execWorker: async (script) => {
        worker = script;
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
      execContainer: async () => {
        throw new Error("container");
      },
    });
    expect(worker).toContain("node build.js");
    expect(result.exitCode).toBe(0);
  });
});
