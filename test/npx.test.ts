import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { npxCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import { integrityOf } from "../src/node/integrity.js";
import { rewriteToCjs } from "../src/node/rewrite.js";
import { runWithModules, type ModuleFn } from "../src/node/runtime.js";
import { packTarGz } from "../src/node/tar.js";
import { decideBackend } from "../src/routing.js";
import { buildWorkerCommands } from "../src/commands.js";
import { memoryBucket } from "./memory-bucket.js";

function compile(source: string): ModuleFn {
  const asyncMain = source.startsWith("export async function");
  const body = source.replace(/^export (async )?function main\([^)]*\) \{\n/, "").replace(/\n\}\n?$/, "");
  const rewritten = body.includes("require(") || body.includes("import ") ? body : rewriteToCjs(body);
  if (asyncMain) {
    return new Function(
      "require",
      "module",
      "exports",
      "__filename",
      "__dirname",
      "process",
      "Buffer",
      "console",
      `return (async () => {\n${rewritten}\n})();`,
    ) as ModuleFn;
  }
  return new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    "process",
    "Buffer",
    "console",
    rewritten,
  ) as ModuleFn;
}

function binding(bucket: ReturnType<typeof memoryBucket>, shells: string[]): MjolnirNodeBinding {
  return {
    decide: async (command) => decideBackend(command, buildWorkerCommands()),
    exec: async (command) => {
      shells.push(command);
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    setManifest: async () => undefined,
    runQuickJs: async () => { throw new Error("snapshot test"); },
    async runNode(request) {
      const launcher = request.modules["run.js"] ?? "";
      const modules: Record<string, ModuleFn> = {};
      for (const match of launcher.matchAll(/("(?:\\.|[^"\\])*")\s*:\s*m(\d+)/g)) {
        const id = JSON.parse(match[1] ?? "\"\"") as string;
        const source = request.modules[`u${match[2]}.js`];
        if (source) modules[id] = compile(source);
      }
      return runWithModules(request.input, modules, {
        readFile: async (path) => {
          const { readPackageFile } = await import("../src/node/r2.js");
          const { resolveMount } = await import("../src/node/mount.js");
          const hit = resolveMount(request.input.extraManifest ? { version: 1, roots: [] } : { version: 1, roots: [] }, path);
          void hit;
          return null;
        },
        shell: async (command) => {
          shells.push(command);
          return { stdout: "shell\n", stderr: "", exitCode: 0 };
        },
      });
    },
  };
}

describe("npx", () => {
  it("runs a bin from a package that is only in the cache", async () => {
    const archive = await packTarGz([
      {
        name: "package/package.json",
        data: new TextEncoder().encode(JSON.stringify({ name: "left-pad", version: "1.3.0", bin: { "left-pad": "cli.js" } })),
      },
      { name: "package/cli.js", data: new TextEncoder().encode("console.log('pad')\n") },
    ]);
    const integrity = integrityOf(archive);
    const bucket = memoryBucket();
    const urls: string[] = [];
    const fetchImpl = async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith(".tgz")) return new Response(archive);
      return new Response(
        JSON.stringify({
          "dist-tags": { latest: "1.3.0" },
          versions: {
            "1.3.0": {
              version: "1.3.0",
              dist: { tarball: "https://example.test/left-pad.tgz", integrity },
              bin: { "left-pad": "cli.js" },
            },
          },
        }),
      );
    };
    const shells: string[] = [];
    const fs = new InMemoryFs();
    const deps = {
      env: { PACKAGES: bucket, MJOLNIR: binding(bucket, shells) },
      registry: "https://registry.example",
      runnerSource: "",
      fetch: fetchImpl,
      workerCommands: buildWorkerCommands(),
    };
    const first = await npxCommand(["left-pad"], { fs, cwd: "/workspace", env: {} }, deps);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.stdout).toContain("pad");
    const second = await npxCommand(["left-pad"], { fs, cwd: "/workspace", env: {} }, deps);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(second.stdout).toContain("pad");
    expect(urls.filter((url) => url.endsWith(".tgz"))).toHaveLength(1);
  });
});
