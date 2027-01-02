import { mkdir, writeFile } from "node:fs/promises";

import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { buildBiomeLauncher } from "../src/node/biome-launcher.js";
import { DEFAULT_BIOME_GLOBS } from "../src/node/biome-glob.js";
import { biomeRunnerSource } from "../src/node/generated/biome-runner-source.js";
import { preloadBiomeSnapshot } from "../src/node/biome-preload.js";
import { biome2612, workspaceWithBiome } from "./biome-fs.js";

describe("biome dynamic worker", () => {
  it("formats and lints inside workerd with a precompiled wasm module", async () => {
    const install = await biome2612();
    const { bridge } = await workspaceWithBiome({
      "/workspace/biome.json": `${JSON.stringify(
        {
          formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
          javascript: { formatter: { quoteStyle: "single" } },
          linter: { enabled: true, rules: { preset: "recommended" } },
        },
        null,
        2,
      )}\n`,
      "/workspace/src/index.ts": 'const unused = "hi"\n',
    });
    const snapshot = await preloadBiomeSnapshot(bridge, {
      cwd: "/workspace",
      args: ["check", "src/index.ts"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: false,
    });
    expect(snapshot.loadedPaths).toEqual(expect.arrayContaining(["/workspace/src/index.ts", "/workspace/biome.json"]));
    const started = Date.now();
    const result = await runInWorkerd(install, snapshot, "biome-worker");
    expect(result.stderr).toContain("noUnusedVariables");
    expect(result.stderr).toContain("format");
    expect(result.exitCode).toBe(1);
    expect(result.memoryBytes).toBeGreaterThan(70 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(60000);
  }, 120000);

  it("runs a multi-file fixture and reports timing and wasm memory", async () => {
    const files: Record<string, string> = {
      "/workspace/package.json": `${JSON.stringify({ name: "app", version: "1.0.0" }, null, 2)}\n`,
      "/workspace/biome.json": `${JSON.stringify(
        {
          formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
          linter: { enabled: true, rules: { preset: "recommended" } },
        },
        null,
        2,
      )}\n`,
    };
    for (let i = 0; i < 25; i += 1) {
      files[`/workspace/src/mod${i}.ts`] = `export const value${i} = ${i};\n`;
    }
    const { bridge } = await workspaceWithBiome(files);
    const snapshot = await preloadBiomeSnapshot(bridge, {
      cwd: "/workspace",
      args: ["check", "."],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: false,
    });
    expect(snapshot.targets.length).toBeGreaterThanOrEqual(26);
    expect(snapshot.targets).toEqual(expect.arrayContaining(["/workspace/src/mod0.ts", "/workspace/biome.json"]));
    expect(snapshot.targets.every((path) => path.endsWith(".ts") || path.endsWith(".json"))).toBe(true);
    const install = await biome2612();
    const started = Date.now();
    const result = await runInWorkerd(install, snapshot, "biome-worker-multi");
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(`Checked ${snapshot.targets.length} files`);
    expect(result.memoryBytes).toBeGreaterThan(70 * 1024 * 1024);
    expect(result.memoryBytes).toBeLessThan(128 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(90000);
    console.log(
      `biome workerd multi-file: ${result.elapsedMs}ms, wasm memory ${result.memoryBytes} bytes, files ${snapshot.targets.length}`,
    );
  }, 120000);
});

async function runInWorkerd(
  install: { wasm: Uint8Array; glue: string },
  snapshot: {
    files: Array<{ path: string; content: string }>;
    targets: string[];
    configuration: Record<string, unknown>;
    configPath: string | null;
  },
  cacheName: string,
) {
  const dir = new URL(`../node_modules/.cache/${cacheName}/`, import.meta.url).pathname;
  await mkdir(dir, { recursive: true });
  const host = `
    import wasmBytes from "./biome-wasm.bin";
    const runner = ${JSON.stringify(biomeRunnerSource)};
    const launcher = ${JSON.stringify(buildBiomeLauncher())};
    const glue = ${JSON.stringify(install.glue)};
    const input = ${JSON.stringify({
      command: "check",
      write: false,
      unsafe: false,
      cwd: "/workspace",
      version: "2.6.12",
      files: snapshot.files.map((file) => ({
        path: file.path,
        dataBase64: Buffer.from(file.content).toString("base64"),
      })),
      targets: snapshot.targets,
      configuration: snapshot.configuration,
      configPath: snapshot.configPath,
    })};
    export default {
      async fetch(request, env) {
        const bytes = wasmBytes instanceof ArrayBuffer ? wasmBytes : wasmBytes.buffer;
        const t0 = Date.now();
        const worker = env.LOADER.get(${JSON.stringify(cacheName)}, () => ({
          compatibilityDate: "2025-12-10",
          compatibilityFlags: ["nodejs_compat"],
          mainModule: "biome-run.js",
          modules: {
            "biome-runtime.js": runner,
            "biome-run.js": launcher,
            "biome_wasm_bg.js": glue,
            "biome_wasm_bg.wasm": { wasm: bytes },
          },
        }));
        const response = await worker.getEntrypoint().fetch("https://dynamic.worker/biome", {
          method: "POST",
          body: JSON.stringify(input),
        });
        const result = await response.json();
        return Response.json({ ...result, elapsedMs: Date.now() - t0 });
      },
    };
  `;
  await writeFile(`${dir}host.js`, host);
  await writeFile(`${dir}biome-wasm.bin`, install.wasm);
  const runtime = new Miniflare({
    modulesRoot: dir,
    modules: [
      { type: "ESModule", path: `${dir}host.js` },
      { type: "Data", path: `${dir}biome-wasm.bin` },
    ],
    compatibilityDate: "2025-12-10",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    workerLoaders: { LOADER: {} },
  });
  try {
    const response = await runtime.dispatchFetch("https://mjolnir.test/biome");
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return JSON.parse(body) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      memoryBytes: number;
      elapsedMs: number;
    };
  } finally {
    await runtime.dispose();
  }
}
