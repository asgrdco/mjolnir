import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { ghRemoteStoreSource, ghWorkerModules } from "../src/gh/worker.js";

/** `(module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))` */
const ADD_WASM = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03,
  0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20,
  0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

function wasmBase64(): string {
  return Buffer.from(ADD_WASM).toString("base64");
}

describe("gh wasm Worker Loader", () => {
  it("rejects runtime compile and runs a Worker Loader wasm module", async () => {
    const script = `
      import { exports } from "cloudflare:workers";
      const wasmB64 = ${JSON.stringify(wasmBase64())};
      function bytes() {
        const bin = atob(wasmB64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      export default {
        async fetch(request, env) {
          const mode = new URL(request.url).searchParams.get("mode");
          const raw = bytes();
          if (mode === "compile") {
            const compile = await WebAssembly.compile(raw).then(
              () => ({ ok: true }),
              (error) => ({ ok: false, name: error.name, message: String(error.message || error) }),
            );
            const module = await Promise.resolve().then(
              () => new WebAssembly.Module(raw),
            ).then(
              () => ({ ok: true }),
              (error) => ({ ok: false, name: error.name, message: String(error.message || error) }),
            );
            return Response.json({ compile, module });
          }
          const worker = env.LOADER.get("gh-wasm-add", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "main.js",
            modules: {
              "main.js": \`
                import addModule from "./gh.wasm";
                export default {
                  async fetch() {
                    let compileFallback = null;
                    try {
                      await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
                      compileFallback = "compiled-bytes";
                    } catch (error) {
                      compileFallback = error.name + ": " + error.message;
                    }
                    const instance = await WebAssembly.instantiate(addModule, {});
                    return Response.json({
                      module: addModule instanceof WebAssembly.Module,
                      sum: instance.exports.add(2, 3),
                      compileFallback,
                    });
                  }
                };
              \`,
              "gh.wasm": { wasm: raw.buffer },
            },
            globalOutbound: exports.default,
          }));
          const response = await worker.getEntrypoint().fetch("https://dynamic.worker/wasm");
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
      const denied = await mf.dispatchFetch("https://mjolnir.test/?mode=compile");
      const deniedBody = (await denied.json()) as {
        compile: { ok: boolean; message?: string };
        module: { ok: boolean; message?: string };
      };
      expect(deniedBody.compile.ok).toBe(false);
      expect(deniedBody.compile.message).toMatch(/disallowed by embedder/);
      expect(deniedBody.module.ok).toBe(false);
      expect(deniedBody.module.message).toMatch(/disallowed by embedder/);

      const loaded = await mf.dispatchFetch("https://mjolnir.test/?mode=loader");
      const loadedBody = (await loaded.json()) as {
        module: boolean;
        sum: number;
        compileFallback: string;
      };
      expect(loaded.status, JSON.stringify(loadedBody)).toBe(200);
      expect(loadedBody.module).toBe(true);
      expect(loadedBody.sum).toBe(5);
      expect(loadedBody.compileFallback).toMatch(/disallowed by embedder/);
    } finally {
      await mf.dispose();
    }
  }, 30000);

  it("loads the gh worker with { wasm: ArrayBuffer } and keeps filesystem access", async () => {
    const modules = ghWorkerModules();
    const store = ghRemoteStoreSource();
    const script = `
      import { exports } from "cloudflare:workers";
      const wasmB64 = ${JSON.stringify(wasmBase64())};
      const ghModules = ${JSON.stringify(modules)};
      const storeSource = ${JSON.stringify(store)};
      const files = new Map([["/workspace/hello.txt", "from-workspace"]]);
      function bytes() {
        const bin = atob(wasmB64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      export default {
        async fetch(request, env) {
          try {
          const url = new URL(request.url);
          if (url.hostname === "mjolnir-node-fs") {
            const body = await request.json();
            const path = body.payload?.path;
            if (body.op === "readFile") {
              if (!files.has(path)) return Response.json({ error: "ENOENT", message: path });
              const text = files.get(path);
              return Response.json({ dataBase64: btoa(text) });
            }
            if (body.op === "writeFile") {
              files.set(path, atob(body.payload.dataBase64 || ""));
              return Response.json({ ok: true });
            }
            if (body.op === "stat") {
              if (!files.has(path)) return Response.json({ error: "ENOENT", message: path });
              const text = files.get(path);
              return Response.json({ stat: { isDirectory: false, isFile: true, isSymbolicLink: false, size: text.length, mtimeMs: 0 } });
            }
            return Response.json({ error: "ENOSYS", message: body.op });
          }
          const wasm = bytes().buffer;
          const ghWorker = env.LOADER.get("gh-runtime", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "gh-worker.js",
            modules: {
              ...Object.fromEntries(Object.entries(ghModules).map(([name, mod]) => [name, mod.js])),
              "gh.wasm": { wasm },
            },
            globalOutbound: exports.default,
          }));
          const ghResponse = await ghWorker.getEntrypoint().fetch("https://dynamic.worker/gh", {
            method: "POST",
            body: JSON.stringify({
              args: ["--version"],
              cwd: "/workspace",
              env: { GH_TOKEN: "token", GITHUB_TOKEN: "token" },
              stdinBase64: "",
              host: "https://mjolnir-node-fs/fs?id=test",
              token: "gh-1",
            }),
          });
          const ghResult = JSON.parse(await ghResponse.text());
          const fsWorker = env.LOADER.get("gh-fs", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "fs.js",
            modules: {
              "fs.js": \`
                \${storeSource}
                export default {
                  async fetch(request) {
                    const input = await request.json();
                    const fs = remoteStore(input.host, input.token);
                    await fs.writeFile("/workspace/out.txt", new TextEncoder().encode("written-by-gh"));
                    const text = new TextDecoder().decode(await fs.readFile("/workspace/hello.txt"));
                    const written = new TextDecoder().decode(await fs.readFile("/workspace/out.txt"));
                    return Response.json({ text, written });
                  }
                };
              \`,
            },
            globalOutbound: exports.default,
          }));
          const fsResponse = await fsWorker.getEntrypoint().fetch("https://dynamic.worker/fs", {
            method: "POST",
            body: JSON.stringify({ host: "https://mjolnir-node-fs/fs?id=test", token: "gh-1" }),
          });
          return Response.json({
            wasmBytes: wasm.byteLength,
            ghResult,
            fs: JSON.parse(await fsResponse.text()),
          });
          } catch (error) {
            return new Response(String(error && error.stack || error), { status: 500 });
          }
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
      const response = await mf.dispatchFetch("https://mjolnir.test/run");
      const bodyText = await response.text();
      expect(response.status, bodyText).toBe(200);
      const body = JSON.parse(bodyText) as {
        wasmBytes: number;
        ghResult: { exitCode: number; stdout: string; stderr: string };
        fs: { text: string; written: string };
      };
      expect(body.wasmBytes).toBe(ADD_WASM.byteLength);
      expect(body.ghResult.stderr).not.toMatch(/disallowed by embedder/);
      expect(body.ghResult.stderr).not.toMatch(/WebAssembly\.compile/);
      expect(body.ghResult.stderr).not.toMatch(/did not deliver gh\.wasm/);
      expect(body.ghResult.stderr.length).toBeGreaterThan(0);
      expect(body.ghResult.exitCode).not.toBe(0);
      expect(body.fs).toEqual({ text: "from-workspace", written: "written-by-gh" });
    } finally {
      await mf.dispose();
    }
  }, 30000);
});
