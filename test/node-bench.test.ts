import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { createLiveFs } from "../src/node/live-fs.js";
import { rewriteToCjs } from "../src/node/rewrite.js";
import { runWithModules, type ModuleFn, type RunInput } from "../src/node/runtime.js";
import { buildSnapshot } from "../src/node/snapshot.js";
import { runQuickJsLive } from "../src/node/quickjs-run.js";
import { memoryBucket } from "./memory-bucket.js";

function compile(source: string): ModuleFn {
  return new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    "process",
    "Buffer",
    "console",
    rewriteToCjs(source),
  ) as ModuleFn;
}

function snapshotInput(filename: string, snapshot: Awaited<ReturnType<typeof buildSnapshot>>): RunInput {
  return {
    filename,
    entryId: filename,
    argv: ["node", filename],
    execArgv: [],
    cwd: "/workspace",
    env: {},
    stdin: "",
    snapshot: snapshot.nodes,
    readonlyPrefixes: snapshot.readonlyPrefixes,
    resolutions: {},
  };
}

async function time(run: () => Promise<{ exitCode: number; stderr: string }>): Promise<number> {
  const start = performance.now();
  const result = await run();
  const ms = performance.now() - start;
  expect(result.exitCode, result.stderr).toBe(0);
  return ms;
}

describe("node backend benchmarks", () => {
  it("compares snapshot and quickjs on a cli, a build, and a require chain", async () => {
    const files: Record<string, string> = {
      "/workspace/input.txt": "hello",
      "/workspace/cli.js": `
        const fs = require("fs");
        const text = fs.readFileSync("/workspace/input.txt", "utf8");
        console.log(text.padStart(8, " "));
      `,
      "/workspace/build.js": `
        const fs = require("fs");
        let n = 0;
        for (let i = 0; i < 40; i++) {
          fs.writeFileSync("/workspace/out/" + i + ".txt", "v" + i);
          n += fs.readFileSync("/workspace/out/" + i + ".txt", "utf8").length;
        }
        console.log(String(n));
      `,
    };
    let chain = "module.exports = 1;\n";
    files["/workspace/mod0.js"] = chain;
    for (let i = 39; i >= 1; i -= 1) {
      files[`/workspace/mod${i}.js`] = `module.exports = require("./mod${i - 1}") + 1;\n`;
    }
    files["/workspace/graph.js"] = `console.log(String(require("./mod39")));\n`;

    const fs = new InMemoryFs(files);
    await fs.mkdir("/workspace/out", { recursive: true });
    const bucket = memoryBucket();
    const manifest = { version: 1 as const, roots: [] };
    const live = createLiveFs({ fs, bucket, manifest });

    async function snapshotCase(filename: string, modules: Record<string, ModuleFn>) {
      const snapshot = await buildSnapshot(fs, bucket, manifest, "/workspace");
      return runWithModules(snapshotInput(filename, snapshot), modules);
    }
    async function quickCase(filename: string) {
      return runQuickJsLive(
        { filename, source: await fs.readFile(filename), cwd: "/workspace", argv: ["node", filename], env: {} },
        live,
      );
    }

    const graphModules: Record<string, ModuleFn> = { "/workspace/graph.js": compile(files["/workspace/graph.js"]!) };
    for (let i = 0; i < 40; i += 1) graphModules[`/workspace/mod${i}.js`] = compile(files[`/workspace/mod${i}.js`]!);

    const rows: Array<{ case: string; snapshotMs: number; quickjsMs: number }> = [];
    const cases: Array<{ name: string; file: string; modules: Record<string, ModuleFn> }> = [
      { name: "cli", file: "/workspace/cli.js", modules: { "/workspace/cli.js": compile(files["/workspace/cli.js"]!) } },
      { name: "build-40", file: "/workspace/build.js", modules: { "/workspace/build.js": compile(files["/workspace/build.js"]!) } },
      { name: "require-40", file: "/workspace/graph.js", modules: graphModules },
    ];
    for (const item of cases) {
      await snapshotCase(item.file, item.modules);
      await quickCase(item.file);
      const snapshotMs = await time(() => snapshotCase(item.file, item.modules));
      const quickjsMs = await time(() => quickCase(item.file));
      rows.push({ case: item.name, snapshotMs: Math.round(snapshotMs * 10) / 10, quickjsMs: Math.round(quickjsMs * 10) / 10 });
    }
    console.log(JSON.stringify(rows));
    expect(rows).toHaveLength(3);
  }, 60000);
});
