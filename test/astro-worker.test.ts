import { createServer } from "node:http";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

import { bridgeReader, runAstroJob } from "../src/node/astro-job.js";
import { resolveAstroSpecifier } from "../src/node/astro-resolve.js";
import { diskBridge, ensureAstroFixture, nativeAstroBuild, readDist } from "./astro-fs.js";

describe("astro worker build", () => {
  it("builds the static fixture in workerd and matches native astro build", async () => {
    const root = await ensureAstroFixture();
    await nativeAstroBuild(root);
    const native = await readDist(root);

    const bridge = diskBridge(root);
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { op: string; payload: Record<string, unknown> };
      const result =
        body.op === "resolve"
          ? await (async () => {
              const resolved = await resolveAstroSpecifier(
                bridgeReader(bridge),
                String(body.payload?.from ?? "/workspace"),
                String(body.payload?.spec ?? ""),
                String(body.payload?.root ?? "/workspace"),
              );
              return resolved ? { text: resolved } : { error: "MODULE_NOT_FOUND", message: String(body.payload?.spec ?? "") };
            })()
          : await bridge.call(body.op, body.payload ?? {});
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const fsHost = `http://127.0.0.1:${address.port}/fs`;

    const mf = new Miniflare({
      modules: true,
      script: `
        import { exports } from "cloudflare:workers";
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.hostname === "mjolnir-node-fs") {
              const body = await request.text();
              const forwarded = await fetch(${JSON.stringify(fsHost)}, { method: "POST", body, headers: { "content-type": "application/json" } });
              return new Response(await forwarded.text(), { status: forwarded.status, headers: { "content-type": "application/json" } });
            }
            const input = await request.json();
            try {
            const modules = {};
            for (const [name, mod] of Object.entries(input.modules)) {
              if (mod.wasmBase64) {
                const bin = atob(mod.wasmBase64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                modules[name] = { wasm: bytes.buffer };
              } else {
                modules[name] = { js: mod.js };
              }
            }
            const worker = env.LOADER.get(input.id, () => ({
              compatibilityDate: input.compatibilityDate || "2025-12-10",
              compatibilityFlags: ["nodejs_compat"],
              mainModule: input.mainModule,
              modules,
              globalOutbound: exports.default,
            }));
            const response = await worker.getEntrypoint().fetch("https://dynamic.worker/astro", {
              method: "POST",
              body: JSON.stringify({ ...input.body, token: "t1", host: "https://mjolnir-node-fs/fs?id=test" }),
            });
            return new Response(await response.text(), { status: response.status });
            } catch (error) {
              return Response.json({ error: String(error && error.stack || error), id: input.id });
            }
          },
        };
      `,
      compatibilityDate: "2025-12-10",
      compatibilityFlags: ["nodejs_compat", "experimental"],
      workerLoaders: { LOADER: {} },
    });

    try {
      const result = await runAstroJob(bridge, { root: "/workspace", args: ["build"] }, async (launch) => {
        const modules: Record<string, { js?: string; wasmBase64?: string }> = {};
        for (const [name, mod] of Object.entries(launch.modules)) {
          if (mod.wasm) modules[name] = { wasmBase64: Buffer.from(mod.wasm).toString("base64") };
          else modules[name] = { js: mod.js ?? "" };
        }
        const response = await mf.dispatchFetch("https://mjolnir.test/launch", {
          method: "POST",
          body: JSON.stringify({
            id: launch.id + "-" + Date.now(),
            mainModule: launch.mainModule,
            modules,
            body: launch.body,
            compatibilityDate: "2025-12-10",
          }),
        });
        const text = await response.text();
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new Error(text.slice(0, 2000));
        }
      });
      expect(result.fallback, result.stderr).toBeUndefined();
      expect(result.exitCode, result.stderr).toBe(0);
      const worker = await readDist(root);
      expect(Object.keys(native)).toContain("404.html");
      expect(Object.keys(native)).not.toContain("404/index.html");
      expect(Object.keys(native).some((name) => name.includes("_draft"))).toBe(false);
      const about = Buffer.from(native["about/index.html"] ?? "", "base64").toString("utf8");
      const missing = Buffer.from(native["404.html"] ?? "", "base64").toString("utf8");
      expect(about).toMatch(/\.note\[data-astro-cid-/);
      expect(missing).toMatch(/\.badge\[data-astro-cid-/);
      expect(Object.keys(worker).sort()).toEqual(Object.keys(native).sort());
      for (const name of Object.keys(native)) {
        expect(worker[name], name).toBe(native[name]);
      }
    } finally {
      await mf.dispose();
      server.close();
    }
  }, 180000);
});
