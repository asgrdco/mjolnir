import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { quickjsWasmBase64, quickjsWorkerSource } from "../src/node/generated/quickjs-worker-source.js";

/**
 * QuickJS runs in one Worker Loader isolate (`get` with a constant id).
 * A sync read suspends that wasm stack. The host call comes back through
 * the worker's default export, which is the only outbound this workerd
 * accepts from a dynamic worker. The same isolate serves the next command.
 */
describe("quickjs dynamic worker", () => {
  it("suspends on a sync read and reuses the isolate", async () => {
    const script = `
      import { exports } from "cloudflare:workers";
      const workerSource = ${JSON.stringify(quickjsWorkerSource)};
      const wasmBase64 = ${JSON.stringify(quickjsWasmBase64)};
      function bytes(value) {
        const binary = atob(value);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out.buffer;
      }
      const sessions = new Map();
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.hostname === "mjolnir-quickjs-host") {
            const body = await request.json();
            const live = sessions.get(body.token);
            if (!live) return Response.json({ error: "ENOENT", message: "gone" });
            return Response.json(await live(body.op, body.payload));
          }
          const worker = env.LOADER.get("mjolnir-quickjs-node", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "worker.js",
            modules: {
              "worker.js": workerSource,
              "quickjs.wasm": { wasm: bytes(wasmBase64) },
            },
            globalOutbound: exports.default,
          }));
          async function once(source, state) {
            const token = crypto.randomUUID();
            sessions.set(token, async (op) => {
              if (op !== "read") return { error: "ENOSYS", message: op };
              const data = state.text;
              state.reads += 1;
              if (state.reads === 1) state.text = "two";
              return { dataBase64: btoa(data) };
            });
            try {
              const response = await worker.getEntrypoint().fetch("https://child/run", {
                method: "POST",
                body: JSON.stringify({
                  token,
                  host: "https://mjolnir-quickjs-host/fs?id=test",
                  input: {
                    filename: "/workspace/live.js",
                    source,
                    cwd: "/workspace",
                    argv: ["node", "live.js"],
                    env: {},
                  },
                }),
              });
              const generation = Number(response.headers.get("x-generation"));
              const body = await response.json();
              return { status: response.status, generation, body };
            } finally {
              sessions.delete(token);
            }
          }
          const state = { text: "one", reads: 0 };
          const first = await once(
            "const fs = require('fs'); const a = fs.readFileSync('/workspace/live.txt', 'utf8'); const b = fs.readFileSync('/workspace/live.txt', 'utf8'); console.log(a + ',' + b);",
            state,
          );
          const second = await once(
            "const fs = require('fs'); console.log(fs.readFileSync('/workspace/live.txt', 'utf8'));",
            { text: "kept", reads: 0 },
          );
          return Response.json({ first, second, reads: state.reads });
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
      const response = await mf.dispatchFetch("https://mjolnir.test/quickjs");
      const body = await response.text();
      expect(response.status, body.slice(0, 800)).toBe(200);
      const result = JSON.parse(body) as {
        first: { status: number; generation: number; body: { exitCode: number; stdout: string; stderr: string } };
        second: { status: number; generation: number; body: { exitCode: number; stdout: string; stderr: string } };
        reads: number;
      };
      expect(result.first.body.exitCode, result.first.body.stderr).toBe(0);
      expect(result.first.body.stdout.trim()).toBe("one,two");
      expect(result.reads).toBe(2);
      expect(result.second.body.exitCode, result.second.body.stderr).toBe(0);
      expect(result.second.body.stdout.trim()).toBe("kept");
      expect(result.first.generation).toBe(1);
      expect(result.second.generation).toBe(2);
    } finally {
      await mf.dispose();
    }
  }, 90000);
});
