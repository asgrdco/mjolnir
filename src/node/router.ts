import { RpcTarget } from "cloudflare:workers";

import { decideBackend } from "../routing.js";
import type { MjolnirExecOptions, RouteDecision } from "../types.js";
import { saveManifest, type ManifestHolder, type ManifestStorage, type MountManifest } from "./manifest.js";
import { QUICKJS_WORKER_ID } from "./limits.js";
import type { LiveResponse } from "./live-fs.js";
import type { QuickJsRunInput, QuickJsRunResult } from "./quickjs-run.js";
import type { RunInput, RunResult } from "./runtime.js";

interface WorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | { js?: string; wasm?: ArrayBuffer }>;
  env?: Record<string, unknown>;
  globalOutbound?: unknown;
}

interface WorkerStub {
    getEntrypoint(): {
    fetch(request: Request): Promise<Response>;
  };
  [Symbol.dispose]?: () => void;
}

interface DynamicLoader {
  load(code: WorkerCode): WorkerStub;
  get(id: string, getCode: () => WorkerCode | Promise<WorkerCode>): WorkerStub;
}

type Egress = { mode: "direct" } | { mode: "none" } | { mode: "http-gateway"; gateway: { fetch(request: Request): Promise<Response> } };

export interface RouterDeps {
  workerCommands: ReadonlySet<string>;
  workerBackendId: string;
  containerBackendId: string;
  exec(command: string, options: MjolnirExecOptions): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  loader: DynamicLoader;
  holder: ManifestHolder;
  storage: ManifestStorage;
  egress?: Egress;
  /** `ctx.id.toString()` of the durable object that owns the workspace. */
  durableObjectId: string;
}

/**
 * Host half of `node` / `npm`. The shell worker calls these methods.
 * `runNode` loads the script on the durable object's Worker Loader, so the
 * shell does not need a nested loader binding.
 */
export class MjolnirRouter extends RpcTarget {
  /** Live filesystems for QuickJS commands currently inside the warm isolate. */
  private readonly quickjsSessions = new Map<string, { call(op: string, payload: Record<string, unknown>): Promise<LiveResponse> }>();

  constructor(private readonly deps: RouterDeps) {
    super();
  }

  /** Called by the QuickJS isolate. The token selects this command's filesystem. */
  hostCall(token: string, op: string, payload: Record<string, unknown>): Promise<LiveResponse> {
    const live = this.quickjsSessions.get(token);
    if (!live) return Promise.resolve({ error: "ENOENT", message: "quickjs session is gone" });
    return live.call(op, payload);
  }

  /** `fetch` handler for `https://mjolnir-quickjs-host/`. The worker entry forwards it here. */
  async hostFetch(request: Request): Promise<Response> {
    let body: { token?: string; op?: string; payload?: Record<string, unknown> };
    try {
      body = await request.json() as { token?: string; op?: string; payload?: Record<string, unknown> };
    } catch {
      return Response.json({ error: "EIO", message: "quickjs host body is not json" }, { status: 400 });
    }
    if (!body.token || !body.op) {
      return Response.json({ error: "EIO", message: "quickjs host body is missing token or op" }, { status: 400 });
    }
    return Response.json(await this.hostCall(body.token, body.op, body.payload ?? {}));
  }

  decide(command: string): RouteDecision {
    return decideBackend(command, this.deps.workerCommands, {
      workerBackendId: this.deps.workerBackendId,
      containerBackendId: this.deps.containerBackendId,
    });
  }

  exec(command: string, options: MjolnirExecOptions = {}) {
    return this.deps.exec(command, options);
  }

  async setManifest(manifest: MountManifest): Promise<void> {
    await saveManifest(this.deps.holder, this.deps.storage, manifest);
  }

  /**
   * One warm isolate, reused by id. The guest runs in QuickJS there.
   * `bridge` is per command, so a recycled isolate cannot keep another
   * request's workspace. Eviction only drops the compiled wasm.
   */
  async runQuickJs(request: { input: QuickJsRunInput; bridge: unknown }): Promise<QuickJsRunResult> {
    const token = crypto.randomUUID();
    const bridge = request.bridge as { call(op: string, payload: Record<string, unknown>): Promise<LiveResponse> };
    this.quickjsSessions.set(token, bridge);
    try {
      const { quickjsWorkerSource, quickjsWasmBase64 } = await import("./generated/quickjs-worker-source.js");
      const outbound = await workerLoopback();
      const worker = this.deps.loader.get(QUICKJS_WORKER_ID, () => ({
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "worker.js",
        modules: {
          "worker.js": quickjsWorkerSource,
          "quickjs.wasm": { wasm: base64ToBuffer(quickjsWasmBase64) },
        },
        // A class entrypoint segfaults this workerd, and a durable-object
        // stub cannot be an outbound yet. The worker's own default export
        // can. It forwards `mjolnir-quickjs-host` to this object by id.
        globalOutbound: outbound,
      }));
      const host = `https://mjolnir-quickjs-host/fs?id=${encodeURIComponent(this.deps.durableObjectId)}`;
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/quickjs", {
          method: "POST",
          body: JSON.stringify({ token, input: request.input, host }),
        }),
      );
      const text = await response.text();
      return JSON.parse(text) as QuickJsRunResult;
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `node: ${error instanceof Error ? error.message : error}\n`,
      };
    } finally {
      this.quickjsSessions.delete(token);
    }
  }

  async runNode(request: { modules: Record<string, string>; input: RunInput; bridge?: unknown }): Promise<RunResult> {
    let worker: WorkerStub | undefined;
    try {
      worker = this.deps.loader.load({
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "run.js",
        modules: Object.fromEntries(Object.entries(request.modules).map(([name, js]) => [name, { js }])),
        env: request.bridge ? { BRIDGE: request.bridge } : {},
        ...egressOptions(this.deps.egress),
      });
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/node", {
          method: "POST",
          body: JSON.stringify(request.input),
        }),
      );
      const text = await response.text();
      return JSON.parse(text) as RunResult;
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `node: ${error instanceof Error ? error.message : error}\n`,
        ops: [],
      };
    } finally {
      worker?.[Symbol.dispose]?.();
    }
  }
}

async function workerLoopback(): Promise<{ fetch(request: Request): Promise<Response> }> {
  const workers = await import("cloudflare:workers") as { exports?: { default?: { fetch(request: Request): Promise<Response> } } };
  const entry = workers.exports?.default;
  if (!entry || typeof entry.fetch !== "function") {
    throw new Error("quickjs needs the worker's default export as a loopback. Export the worker fetch as default.");
  }
  return entry;
}

function base64ToBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function egressOptions(egress: Egress | undefined): { globalOutbound?: unknown } {
  if (!egress || egress.mode === "direct") return {};
  if (egress.mode === "none") return { globalOutbound: null };
  return { globalOutbound: egress.gateway };
}
