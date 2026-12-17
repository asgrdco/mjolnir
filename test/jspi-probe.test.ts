import { Miniflare } from "miniflare";
import createWabt from "wabt";
import { describe, expect, it } from "vitest";

describe("JSPI in workerd", () => {
  it("suspends a wasm import on a promise and resumes with the result", async () => {
    const wabt = await createWabt();
    const parsed = wabt.parseWat(
      "probe.wat",
      `(module
        (import "env" "wait" (func $wait (param i32) (result i32)))
        (func (export "run") (param i32) (result i32)
          (call $wait (local.get 0))))`,
    );
    const { buffer } = parsed.toBinary({});
    parsed.destroy();
    const script = `
      import mod from "./probe.wasm";
      export default {
        async fetch() {
          const has = typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";
          if (!has) return Response.json({ has });
          let resumed = false;
          const suspending = new WebAssembly.Suspending(async (n) => {
            await Promise.resolve();
            resumed = true;
            return n + 1;
          });
          const instance = await WebAssembly.instantiate(mod, { env: { wait: suspending } });
          const promising = WebAssembly.promising(instance.exports.run);
          const result = await promising(41);
          return Response.json({ has, result, resumed, flag: null });
        },
      };
    `;
    const mf = new Miniflare({
      modules: [
        { type: "ESModule", path: "index.js", contents: script },
        { type: "CompiledWasm", path: "probe.wasm", contents: buffer },
      ],
      compatibilityDate: "2025-12-10",
      compatibilityFlags: ["nodejs_compat"],
    });
    try {
      const response = await mf.dispatchFetch("https://probe.test/");
      const body = await response.json() as { has: boolean; result: number; resumed: boolean };
      expect(response.status).toBe(200);
      expect(body).toEqual({ has: true, result: 42, resumed: true, flag: null });
    } finally {
      await mf.dispose();
    }
  });
});
