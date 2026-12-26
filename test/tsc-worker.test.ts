import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { tscRunnerSource } from "../src/node/generated/tsc-runner-source.js";
import { wrapCompilerModule } from "../src/node/tsc-runtime.js";
import { buildTscLauncher } from "../src/node/tsc-launcher.js";
import { preloadTscSnapshot, readBridgeFile } from "../src/node/tsc-preload.js";
import { workspaceWithTypescript } from "./tsc-fs.js";

describe("tsc dynamic worker", () => {
  it("runs TypeScript 6.0.3 --version inside workerd", async () => {
    const { bridge } = await workspaceWithTypescript({}, { lib: false });
    const compilerPath = "/workspace/node_modules/typescript/lib/_tsc.js";
    const compilerBytes = await readBridgeFile(bridge, compilerPath);
    if (!compilerBytes) throw new Error("missing compiler");
    const compilerSource = new TextDecoder().decode(compilerBytes);
    const snapshot = await preloadTscSnapshot(bridge, {
      cwd: "/workspace",
      args: ["--version"],
      compilerPath,
    });
    const started = Date.now();
    const script = `
      import { exports } from "cloudflare:workers";
      const runner = ${JSON.stringify(tscRunnerSource)};
      const launcher = ${JSON.stringify(buildTscLauncher())};
      const compiler = ${JSON.stringify(wrapCompilerModule(compilerSource))};
      const input = ${JSON.stringify({ compilerPath, args: ["--version"], cwd: "/workspace", env: {}, snapshot })};
      export default {
        async fetch(request, env) {
          const worker = env.LOADER.get("tsc", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "tsc-run.js",
            modules: {
              "tsc-runtime.js": runner,
              "tsc-run.js": launcher,
              "compiler.js": compiler,
            },
            globalOutbound: exports.default,
          }));
          const response = await worker.getEntrypoint().fetch("https://dynamic.worker/tsc", {
            method: "POST",
            body: JSON.stringify(input),
          });
          return new Response(await response.text(), { status: response.status });
        },
      };
    `;
    const mf = new Miniflare({
      modules: true,
      script,
      compatibilityDate: "2025-12-10",
      compatibilityFlags: ["nodejs_compat", "experimental"],
      workerLoaders: { LOADER: {} },
    });
    try {
      const response = await mf.dispatchFetch("https://mjolnir.test/tsc");
      const body = await response.text();
      expect(response.status, body).toBe(200);
      const result = JSON.parse(body) as { exitCode: number; stdout: string; stderr: string };
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("Version 6.0.3");
      expect(Date.now() - started).toBeLessThan(30000);
    } finally {
      await mf.dispose();
    }
  }, 60000);

  it("compiles a project with libs inside workerd", async () => {
    const { bridge } = await workspaceWithTypescript({
      "/workspace/tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", outDir: "dist", rootDir: "src" },
        include: ["src"],
      }),
      "/workspace/src/index.ts": "export const n: number = 1;\n",
    });
    const compilerPath = "/workspace/node_modules/typescript/lib/_tsc.js";
    const compilerBytes = await readBridgeFile(bridge, compilerPath);
    if (!compilerBytes) throw new Error("missing compiler");
    const compilerSource = new TextDecoder().decode(compilerBytes);
    const snapshot = await preloadTscSnapshot(bridge, {
      cwd: "/workspace",
      args: ["-p", "tsconfig.json"],
      compilerPath,
    });
    const started = Date.now();
    const script = `
      import { exports } from "cloudflare:workers";
      const runner = ${JSON.stringify(tscRunnerSource)};
      const launcher = ${JSON.stringify(buildTscLauncher())};
      const compiler = ${JSON.stringify(wrapCompilerModule(compilerSource))};
      const input = ${JSON.stringify({ compilerPath, args: ["-p", "tsconfig.json"], cwd: "/workspace", env: {}, snapshot })};
      export default {
        async fetch(request, env) {
          const worker = env.LOADER.get("tsc-compile", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "tsc-run.js",
            modules: {
              "tsc-runtime.js": runner,
              "tsc-run.js": launcher,
              "compiler.js": compiler,
            },
            globalOutbound: exports.default,
          }));
          const response = await worker.getEntrypoint().fetch("https://dynamic.worker/tsc", {
            method: "POST",
            body: JSON.stringify(input),
          });
          return new Response(await response.text(), { status: response.status });
        },
      };
    `;
    const mf = new Miniflare({
      modules: true,
      script,
      compatibilityDate: "2025-12-10",
      compatibilityFlags: ["nodejs_compat", "experimental"],
      workerLoaders: { LOADER: {} },
    });
    try {
      const response = await mf.dispatchFetch("https://mjolnir.test/tsc");
      const body = await response.text();
      expect(response.status, body).toBe(200);
      const result = JSON.parse(body) as {
        exitCode: number;
        stdout: string;
        stderr: string;
        changes: Array<{ path: string; kind: string; dataBase64?: string }>;
      };
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      const emitted = result.changes.find((change) => change.path === "/workspace/dist/index.js");
      expect(emitted?.dataBase64).toBeTruthy();
      expect(Buffer.from(emitted?.dataBase64 ?? "", "base64").toString()).toContain("export const n = 1");
      expect(Date.now() - started).toBeLessThan(60000);
    } finally {
      await mf.dispose();
    }
  }, 90000);
});
