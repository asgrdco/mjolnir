import variant from "@jitl/quickjs-wasmfile-release-asyncify";
import { newQuickJSAsyncWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

import type { LiveResponse } from "./live-fs.js";
import { acquireQuickJsModule, runQuickJs, setQuickJsModuleFactory, type QuickJsRunInput, type QuickJsRunResult } from "./quickjs-run.js";

import wasmModule from "./quickjs.wasm";

setQuickJsModuleFactory(() => newQuickJSAsyncWASMModuleFromVariant(newVariant(variant, { wasmModule })));

/**
 * Warm isolate for `loader.get("mjolnir-quickjs-node")`.
 *
 * The entrypoint is `fetch`. A class entrypoint segfaults this workerd, and
 * an RpcTarget in `env` cannot cross `get()`. Each command carries a token.
 * Filesystem calls `fetch` the host name, which the loader's outbound
 * handles. Eviction drops the wasm module and the run counter.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const body = await request.json() as { token: string; input: QuickJsRunInput; host: string };
    const slot = globalThis as { __mjolnirQuickJsRuns?: number };
    slot.__mjolnirQuickJsRuns = (slot.__mjolnirQuickJsRuns ?? 0) + 1;
    const result = await run(body.input, body.token, body.host);
    return Response.json(result, { headers: { "x-generation": String(slot.__mjolnirQuickJsRuns) } });
  },
};

async function hostCall(host: string, token: string, op: string, payload: Record<string, unknown>): Promise<LiveResponse> {
  const response = await fetch(host, {
    method: "POST",
    body: JSON.stringify({ token, op, payload }),
  });
  const text = await response.text();
  try {
    return JSON.parse(text) as LiveResponse;
  } catch {
    return { error: "EIO", message: `quickjs host returned ${response.status}: ${text.slice(0, 200)}` };
  }
}

async function run(input: QuickJsRunInput, token: string, host: string): Promise<QuickJsRunResult> {
  const held = await acquireQuickJsModule();
  try {
    return await runQuickJs(held.module, input, {
      call: (op, payload) => hostCall(host, token, op, payload),
    });
  } finally {
    held.release();
  }
}
