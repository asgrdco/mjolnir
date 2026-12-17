import variant from "@jitl/quickjs-wasmfile-release-asyncify";
import {
  newQuickJSAsyncWASMModuleFromVariant,
  type QuickJSAsyncContext,
  type QuickJSAsyncWASMModule,
} from "quickjs-emscripten-core";

import type { LiveFs } from "./live-fs.js";
import { quickjsPrelude, wrapGuest } from "./quickjs-prelude.js";

export interface QuickJsRunInput {
  filename: string;
  source: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}

export interface QuickJsRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * One QuickJS wasm module per isolate. `loader.get("mjolnir-quickjs-node")`
 * keeps this isolate warm. Each command builds a new runtime and context, so
 * dropping the isolate loses nothing the workspace does not already have.
 */
let idle: Promise<QuickJSAsyncWASMModule> | undefined;

let createModule: () => Promise<QuickJSAsyncWASMModule> = () => newQuickJSAsyncWASMModuleFromVariant(variant);

/**
 * The Node tests load the wasm from the package on disk. The Dynamic Worker
 * passes a compiled module instead, because workerd will not compile wasm
 * bytes from inside an isolate.
 */
export function setQuickJsModuleFactory(next: () => Promise<QuickJSAsyncWASMModule>): void {
  createModule = next;
  idle = undefined;
}

/**
 * Reuse one wasm module when it is idle (the warm `get` isolate), and
 * instantiate another if a command is already suspended in this one.
 * Asyncify can only unwind one call at a time per module.
 */
export async function acquireQuickJsModule(): Promise<{ module: QuickJSAsyncWASMModule; release(): void }> {
  if (idle) {
    const module = await idle;
    idle = undefined;
    return { module, release: () => { idle = Promise.resolve(module); } };
  }
  const module = await createModule();
  const raw = module as unknown as { module: { Asyncify?: { Va: number } } };
  const asyncify = raw.module.Asyncify;
  // The published Asyncify build unwinds into an 80 KiB buffer. A script
  // with a large bytecode frame overflows it and the next allocation faults.
  if (asyncify && asyncify.Va < 1024 * 1024) asyncify.Va = 2 * 1024 * 1024;
  return { module, release: () => { idle = Promise.resolve(module); } };
}

/**
 * `cwrap` of an all-number export skips the Asyncify adapter, so a suspending
 * call returns the unwind sentinel immediately. `{ async: true }` forces the
 * adapter, and the promise resolves only when that wasm call has rewound.
 */
const pendingJobs = new WeakMap<QuickJSAsyncWASMModule, (rt: number, max: number, outPtr: number) => Promise<number>>();

function executePendingJob(module: QuickJSAsyncWASMModule): (rt: number, max: number, outPtr: number) => Promise<number> {
  const cached = pendingJobs.get(module);
  if (cached) return cached;
  const raw = module as unknown as {
    module: {
      cwrap(name: string, ret: string, args: string[], opts: { async: true }): (rt: number, max: number, outPtr: number) => Promise<number>;
    };
  };
  const fn = raw.module.cwrap("QTS_ExecutePendingJob", "number", ["number", "number", "number"], { async: true });
  pendingJobs.set(module, fn);
  return fn;
}

interface JobRuntime {
  hasPendingJob(): boolean;
  rt: { value: number };
  memory: {
    newMutablePointerArray(count: number): {
      value: { ptr: number; typedArray: Uint32Array };
      dispose(): void;
    };
  };
  contextMap: Map<number, QuickJSAsyncContext>;
  ffi: {
    QTS_FreeValuePointerRuntime(rt: number, value: number): void;
  };
}

/**
 * QuickJS resolves promises on its job queue. `resolvePromise` waits for a
 * host callback that never runs unless something executes those jobs, and a
 * job can itself suspend on `host`, so the sync executor is the wrong one.
 */
async function drainJobs(ctx: QuickJSAsyncContext, module: QuickJSAsyncWASMModule): Promise<void> {
  const runtime = ctx.runtime as unknown as JobRuntime;
  const pending = executePendingJob(module);
  for (let i = 0; i < 100_000 && runtime.hasPendingJob(); i++) {
    const ctxPtrOut = runtime.memory.newMutablePointerArray(1);
    const valuePtr = await pending(runtime.rt.value, 1, ctxPtrOut.value.ptr);
    const ctxPtr = ctxPtrOut.value.typedArray[0] ?? 0;
    ctxPtrOut.dispose();
    if (ctxPtr === 0) {
      runtime.ffi.QTS_FreeValuePointerRuntime(runtime.rt.value, valuePtr);
      continue;
    }
    const owner = runtime.contextMap.get(ctxPtr) ?? ctx;
    const view = owner as unknown as {
      getMemory(rt: number): { heapValueHandle(ptr: number): { dispose(): void } };
      typeof(handle: { dispose(): void }): string;
      dump(handle: { dispose(): void }): unknown;
    };
    const result = view.getMemory(runtime.rt.value).heapValueHandle(valuePtr);
    if (view.typeof(result) === "number") {
      result.dispose();
      continue;
    }
    const dumped = view.dump(result);
    throw new Error(typeof dumped === "string" ? dumped : JSON.stringify(dumped));
  }
  if (runtime.hasPendingJob()) throw new Error("QuickJS job queue did not drain");
}

export async function runQuickJs(module: QuickJSAsyncWASMModule, input: QuickJsRunInput, live: LiveFs): Promise<QuickJsRunResult> {
  const ctx = module.newContext();
  const host = ctx.newAsyncifiedFunction("host", async (opHandle, payloadHandle) => {
    const op = ctx.getString(opHandle);
    const payloadText = ctx.getString(payloadHandle);
    try {
      const payload = JSON.parse(payloadText) as Record<string, unknown>;
      const result = await live.call(op, payload);
      return ctx.newString(JSON.stringify(result));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return ctx.newString(JSON.stringify({ error: "EIO", message: `${op}: ${message}` }));
    }
  });
  ctx.setProp(ctx.global, "host", host);
  try {
    const code = wrapGuest(quickjsPrelude(input), input.source);
    const evaluated = await ctx.evalCodeAsync(code, input.filename);
    const promise = ctx.unwrapResult(evaluated);
    await drainJobs(ctx, module);
    const dumped = ctx.dump(promise);
    const value = dumped && typeof dumped === "object" && "type" in dumped && dumped.type === "fulfilled"
      ? (dumped as { value: unknown }).value
      : dumped;
    const parsed = (typeof value === "string" ? JSON.parse(value) : value) as {
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    } | undefined;
    return {
      exitCode: parsed?.exitCode ?? 1,
      stdout: parsed?.stdout ?? "",
      stderr: parsed?.stderr ?? "",
    };
  } finally {
    host.dispose();
    ctx.dispose();
  }
}

export async function runQuickJsLive(
  input: QuickJsRunInput,
  live: LiveFs,
): Promise<QuickJsRunResult> {
  const held = await acquireQuickJsModule();
  try {
    return await runQuickJs(held.module, input, live);
  } finally {
    held.release();
  }
}

export type { QuickJSAsyncContext };
