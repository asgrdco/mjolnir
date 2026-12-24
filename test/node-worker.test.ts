import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { buildLauncher } from "../src/node/launcher.js";
import { runnerSource } from "../src/node/generated/runner-source.js";
import { wrapUserModule } from "../src/node/rewrite.js";

/**
 * Loads the node runtime as a Dynamic Worker through Miniflare's Worker
 * Loader. Filesystem calls leave the isolate and come back through the
 * worker's default export, which is the outbound this workerd accepts.
 */
describe("dynamic worker", () => {
  it("reads and writes the live workspace with fs/promises", async () => {
    const filename = "/workspace/hello.js";
    const user = wrapUserModule(
      `
        const fs = require("fs/promises");
        await fs.writeFile("/workspace/hello.txt", "from-worker");
        let code = "";
        try { await fs.writeFile("/workspace/node_modules/pkg/x.js", "no"); }
        catch (error) { code = error.code; }
        const first = await fs.readFile("/workspace/live.txt", "utf8");
        const second = await fs.readFile("/workspace/live.txt", "utf8");
        console.log(await fs.readFile("/workspace/hello.txt", "utf8"));
        console.log(code);
        console.log(first + "," + second);
      `,
      true,
    );
    const script = `
      import { exports } from "cloudflare:workers";
      const runnerSource = ${JSON.stringify(runnerSource)};
      const launcher = ${JSON.stringify(buildLauncher([{ moduleName: "u0.js", id: filename }]))};
      const user = ${JSON.stringify(user)};
      const files = new Map([["/workspace/live.txt", "one"], ["/workspace/node_modules/pkg/x.js", "pkg"]]);
      let reads = 0;
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.hostname === "mjolnir-node-fs") {
            const body = await request.json();
            const path = body.payload?.path;
            if (body.op === "write" && String(path).startsWith("/workspace/node_modules/")) {
              return Response.json({ error: "EROFS", message: "read-only file system" });
            }
            if (body.op === "write") {
              const binary = atob(body.payload.dataBase64 || "");
              files.set(path, binary);
              return Response.json({ ok: true });
            }
            if (body.op === "read" || body.op === "stat") {
              if (!files.has(path)) return Response.json({ error: "ENOENT", message: path });
              const data = files.get(path);
              if (body.op === "stat") return Response.json({ stat: { kind: "file", mode: 420, size: data.length, mtimeMs: 0 } });
              if (path === "/workspace/live.txt") {
                reads += 1;
                const seen = data;
                if (reads === 1) files.set(path, "two");
                return Response.json({ dataBase64: btoa(seen), bytesRead: seen.length, size: seen.length });
              }
              return Response.json({ dataBase64: btoa(data), bytesRead: data.length, size: data.length });
            }
            return Response.json({ error: "ENOSYS", message: body.op });
          }
          const worker = env.LOADER.get("node-fs", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "run.js",
            modules: {
              "runtime.js": runnerSource,
              "run.js": launcher,
              "u0.js": user,
            },
            globalOutbound: exports.default,
          }));
          const response = await worker.getEntrypoint().fetch("https://dynamic.worker/node", {
            method: "POST",
            body: JSON.stringify({
              filename: ${JSON.stringify(filename)},
              entryId: ${JSON.stringify(filename)},
              argv: ["node", ${JSON.stringify(filename)}],
              execArgv: [],
              cwd: "/workspace",
              env: {},
              stdin: "",
              host: "https://mjolnir-node-fs/fs?id=test",
              token: "t1",
            }),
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
      const result = JSON.parse(body) as { exitCode: number; stdout: string; stderr: string };
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("from-worker");
      expect(result.stdout).toContain("EROFS");
      expect(result.stdout).toContain("one,two");
    } finally {
      await mf.dispose();
    }
  }, 30000);
});
