import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { buildLauncher } from "../src/node/launcher.js";
import { runnerSource } from "../src/node/generated/runner-source.js";
import { wrapUserModule } from "../src/node/rewrite.js";
import type { RunInput } from "../src/node/runtime.js";

/**
 * Loads the real node runtime as a Dynamic Worker through Miniflare's
 * Worker Loader (the same binding wrangler exposes as `worker_loaders`).
 * This is the path `MJOLNIR.runNode` uses in production.
 */
describe("dynamic worker", () => {
  it("runs a script inside a Worker Loader isolate", async () => {
    const filename = "/workspace/hello.js";
    const user = wrapUserModule(
      `
        const fs = require("fs");
        fs.writeFileSync("/workspace/hello.txt", "from-worker");
        let code = "";
        try { fs.writeFileSync("/workspace/node_modules/pkg/x.js", "no"); }
        catch (error) { code = error.code; }
        console.log(fs.readFileSync("/workspace/hello.txt", "utf8"));
        console.log(code);
      `,
      true,
    );
    const input: RunInput = {
      filename,
      entryId: filename,
      argv: ["node", filename],
      execArgv: [],
      cwd: "/workspace",
      env: {},
      stdin: "",
      snapshot: [{ path: "/workspace", kind: "dir", mode: 0o755 }],
      readonlyPrefixes: ["/workspace/node_modules/pkg"],
      resolutions: {},
    };
    const script = `
      const runnerSource = ${JSON.stringify(runnerSource)};
      const launcher = ${JSON.stringify(buildLauncher([{ moduleName: "u0.js", id: filename }]))};
      const user = ${JSON.stringify(user)};
      const input = ${JSON.stringify(input)};
      export default {
        async fetch(_request, env) {
          const worker = env.LOADER.get("node-fs", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "run.js",
            modules: {
              "runtime.js": runnerSource,
              "run.js": launcher,
              "u0.js": user,
            },
          }));
          const response = await worker.getEntrypoint().fetch("https://dynamic.worker/node", {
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
      const response = await mf.dispatchFetch("https://mjolnir.test/node");
      const body = await response.text();
      expect(response.status, body).toBe(200);
      const result = JSON.parse(body) as { exitCode: number; stdout: string; stderr: string; ops: Array<{ op: string; path?: string }> };
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("from-worker");
      expect(result.stdout).toContain("EROFS");
      expect(result.ops.some((op) => op.op === "write" && op.path === "/workspace/hello.txt")).toBe(true);
    } finally {
      await mf.dispose();
    }
  }, 120_000);
});
