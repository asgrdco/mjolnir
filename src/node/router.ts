import { RpcTarget } from "cloudflare:workers";

import { createGhWasmCache, type GhWasmFetch } from "../gh/load.js";
import { GH_WORKER_MAIN, ghWorkerModules } from "../gh/worker.js";
import { decideBackend } from "../routing.js";
import type { MjolnirExecOptions, RouteDecision } from "../types.js";
import { NODE_FS_HOST } from "./limits.js";
import { saveManifest, type ManifestHolder, type ManifestStorage, type MountManifest } from "./manifest.js";
import type { FsResponse } from "./promise-fs.js";
import type { RunInput, RunResult } from "./runtime.js";
import { runTscJob } from "./tsc-job.js";
import { buildTscLauncher } from "./tsc-launcher.js";
import { wrapCompilerModule, type TscRunInput, type TscRunResult } from "./tsc-runtime.js";
import { tscRunnerSource } from "./generated/tsc-runner-source.js";
import { seedBiomeCursor, vfsFromWorkspace } from "./biome-changed.js";
import { runBiomeJob, type BiomeWorkerPayload } from "./biome-job.js";
import { buildBiomeLauncher } from "./biome-launcher.js";
import { biomeRunnerSource } from "./generated/biome-runner-source.js";
import type { BiomeRunResult } from "./biome-runtime.js";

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
  load?(code: WorkerCode): WorkerStub;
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
  /** Host-side `gh.wasm` fetch. Omitted when `gh` is off the worker. */
  gh?: {
    wasmURL: string;
    wasmExecSource?: string;
    fetch?: GhWasmFetch;
  };
  /**
   * Workspace that owns the Durable Object SQLite store. Biome reads
   * `vfs_nodes` / `vfs_changes` from `workspace.db` to find changed files.
   */
  getWorkspace?: () => Promise<unknown> | unknown;
}

interface NodeBridge {
  call(op: string, payload: Record<string, unknown>): Promise<FsResponse>;
}

/**
 * Host half of `node` / `npm` / `gh`. The shell worker calls these methods.
 * `runNode`, `runTsc`, `runBiome`, and `runGh` load work on the durable object's
 * Worker Loader, so the shell does not need a nested loader binding.
 */
export class MjolnirRouter extends RpcTarget {
  /** Live filesystem bridges for node commands currently inside a Dynamic Worker. */
  private readonly sessions = new Map<string, NodeBridge>();
  private readonly wasmCache = createGhWasmCache((url) => (this.deps.gh?.fetch ?? fetch)(url));

  constructor(private readonly deps: RouterDeps) {
    super();
  }

  /** `fetch` handler for `https://mjolnir-node-fs/`. The worker entry forwards it here. */
  async hostFetch(request: Request): Promise<Response> {
    let body: { token?: string; op?: string; payload?: Record<string, unknown> };
    try {
      body = (await request.json()) as { token?: string; op?: string; payload?: Record<string, unknown> };
    } catch {
      return Response.json({ error: "EIO", message: "node fs body is not json" }, { status: 400 });
    }
    const bridge = body.token ? this.sessions.get(body.token) : undefined;
    if (!bridge || !body.op) {
      return Response.json({ error: "ENOENT", message: "node fs session is gone" }, { status: 404 });
    }
    return Response.json(await bridge.call(body.op, body.payload ?? {}));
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

  async runTsc(request: {
    compilerPath: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    bridge?: unknown;
  }): Promise<RunResult> {
    const token = crypto.randomUUID();
    const bridge = request.bridge as NodeBridge | undefined;
    if (!bridge) {
      return { exitCode: 1, stdout: "", stderr: "tsc: filesystem bridge is missing\n" };
    }
    this.sessions.set(token, bridge);
    try {
      const result = await runTscJob(
        bridge,
        {
          compilerPath: request.compilerPath,
          args: request.args,
          cwd: request.cwd,
          env: request.env,
        },
        (input) => this.runTscWorker(token, input),
      );
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `tsc: ${error instanceof Error ? error.message : error}\n`,
      };
    } finally {
      this.sessions.delete(token);
    }
  }

  private async runTscWorker(token: string, input: TscRunInput): Promise<TscRunResult> {
    let worker: WorkerStub | undefined;
    try {
      const outbound = await workerLoopback();
      const host = `https://${NODE_FS_HOST}/fs?id=${encodeURIComponent(this.deps.durableObjectId)}`;
      const code: WorkerCode = {
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "tsc-run.js",
        modules: {
          "tsc-runtime.js": { js: tscRunnerSource },
          "tsc-run.js": { js: buildTscLauncher() },
          "compiler.js": { js: wrapCompilerModule(input.compilerSource ?? "") },
        },
        globalOutbound: outbound,
      };
      worker = this.deps.loader.load
        ? this.deps.loader.load(code)
        : this.deps.loader.get(`mjolnir-tsc-${token}-${crypto.randomUUID()}`, () => code);
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/tsc", {
          method: "POST",
          body: JSON.stringify({
            compilerPath: input.compilerPath,
            args: input.args,
            cwd: input.cwd,
            env: input.env,
            snapshot: input.snapshot,
            token,
            host,
          }),
        }),
      );
      const text = await response.text();
      return JSON.parse(text) as TscRunResult;
    } finally {
      worker?.[Symbol.dispose]?.();
    }
  }

  async runBiome(request: {
    wasmPath: string;
    gluePath: string;
    version: string;
    args: string[];
    cwd: string;
    globs: readonly string[];
    changedOnly: boolean;
    bridge?: unknown;
  }): Promise<RunResult & { fallback?: string }> {
    const token = crypto.randomUUID();
    const bridge = request.bridge as NodeBridge | undefined;
    if (!bridge) {
      return { exitCode: 1, stdout: "", stderr: "biome: filesystem bridge is missing\n" };
    }
    this.sessions.set(token, bridge);
    try {
      const vfs = await this.workspaceVfs();
      if (vfs) {
        try {
          await seedBiomeCursor(vfs, this.deps.storage);
        } catch {
          // Missing cursor falls back to a matching-file scan.
        }
      }
      const result = await runBiomeJob(
        bridge,
        {
          wasmPath: request.wasmPath,
          gluePath: request.gluePath,
          version: request.version,
          args: request.args,
          cwd: request.cwd,
          globs: request.globs,
          changedOnly: request.changedOnly,
          vfs,
          revStore: this.deps.storage,
        },
        (payload) => this.runBiomeWorker(token, payload),
      );
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        ...(result.fallback ? { fallback: result.fallback } : {}),
      };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `biome: ${error instanceof Error ? error.message : error}\n`,
      };
    } finally {
      this.sessions.delete(token);
    }
  }

  private async runBiomeWorker(token: string, payload: BiomeWorkerPayload): Promise<BiomeRunResult> {
    let worker: WorkerStub | undefined;
    try {
      const outbound = await workerLoopback();
      const code: WorkerCode = {
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "biome-run.js",
        modules: {
          "biome-runtime.js": { js: biomeRunnerSource },
          "biome-run.js": { js: buildBiomeLauncher() },
          "biome_wasm_bg.js": { js: payload.glueSource },
          "biome_wasm_bg.wasm": { wasm: payload.wasm },
        },
        globalOutbound: outbound,
      };
      worker = this.deps.loader.load
        ? this.deps.loader.load(code)
        : this.deps.loader.get(`mjolnir-biome-${token}-${crypto.randomUUID()}`, () => code);
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/biome", {
          method: "POST",
          body: JSON.stringify({
            command: payload.command,
            write: payload.write,
            unsafe: payload.unsafe,
            cwd: payload.cwd,
            version: payload.version,
            files: payload.files,
            targets: payload.targets,
            configuration: payload.configuration,
            configPath: payload.configPath,
          }),
        }),
      );
      const text = await response.text();
      if (!response.ok) {
        try {
          const parsed = JSON.parse(text) as BiomeRunResult;
          if (parsed && typeof parsed.exitCode === "number") return parsed;
        } catch {
          // Fall through to a readable worker error.
        }
        throw new Error(text.trim() || `worker returned ${response.status}`);
      }
      return JSON.parse(text) as BiomeRunResult;
    } finally {
      worker?.[Symbol.dispose]?.();
    }
  }

  /**
   * Run `gh` in an on-demand Dynamic Worker. The host fetches `gh.wasm`
   * and the Worker Loader compiles `{ wasm: ArrayBuffer }`; the shell
   * isolate never sees the bytes and never calls `WebAssembly.compile`.
   */
  async runGh(request: {
    args: string[];
    cwd: string;
    env: Record<string, string>;
    stdinBase64?: string;
    bridge?: unknown;
  }): Promise<RunResult> {
    const gh = this.deps.gh;
    if (!gh) {
      return { exitCode: 1, stdout: "", stderr: "gh: is disabled\n" };
    }
    const token = crypto.randomUUID();
    const bridge = request.bridge as NodeBridge | undefined;
    if (bridge) this.sessions.set(token, bridge);
    let worker: WorkerStub | undefined;
    try {
      const outbound = await workerLoopback();
      const host = `https://${NODE_FS_HOST}/fs?id=${encodeURIComponent(this.deps.durableObjectId)}`;
      const wasm = await this.wasmCache.load(gh.wasmURL);
      const modules: WorkerCode["modules"] = {
        ...ghWorkerModules(gh.wasmExecSource),
        "gh.wasm": { wasm: wasm.slice(0) },
      };
      const code: WorkerCode = {
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: GH_WORKER_MAIN,
        modules,
        globalOutbound: outbound,
      };
      worker = this.deps.loader.get
        ? this.deps.loader.get(`mjolnir-gh-${this.deps.durableObjectId}`, () => code)
        : this.deps.loader.load
          ? this.deps.loader.load(code)
          : undefined;
      if (!worker) throw new Error("Worker Loader is missing");
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/gh", {
          method: "POST",
          body: JSON.stringify({
            args: request.args,
            cwd: request.cwd,
            env: request.env,
            stdinBase64: request.stdinBase64,
            token,
            host,
          }),
        }),
      );
      const text = await response.text();
      return JSON.parse(text) as RunResult;
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `gh: ${error instanceof Error ? error.message : error}\n`,
      };
    } finally {
      this.sessions.delete(token);
    }
  }

  async runNode(request: { modules: Record<string, string>; input: RunInput; bridge?: unknown }): Promise<RunResult> {
    const token = crypto.randomUUID();
    const bridge = request.bridge as NodeBridge | undefined;
    if (bridge) this.sessions.set(token, bridge);
    let worker: WorkerStub | undefined;
    try {
      const outbound = await workerLoopback();
      const host = `https://${NODE_FS_HOST}/fs?id=${encodeURIComponent(this.deps.durableObjectId)}`;
      const code: WorkerCode = {
        compatibilityDate: "2026-06-17",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "run.js",
        modules: Object.fromEntries(Object.entries(request.modules).map(([name, js]) => [name, { js }])),
        // A durable-object stub cannot be an outbound on this workerd.
        // The worker's own default export can, and it forwards this host.
        globalOutbound: outbound,
      };
      worker = this.deps.loader.load
        ? this.deps.loader.load(code)
        : this.deps.loader.get(`mjolnir-node-${token}`, () => code);
      const response = await worker.getEntrypoint().fetch(
        new Request("https://mjolnir.local/node", {
          method: "POST",
          body: JSON.stringify({ ...request.input, token, host }),
        }),
      );
      const text = await response.text();
      return JSON.parse(text) as RunResult;
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `node: ${error instanceof Error ? error.message : error}\n`,
      };
    } finally {
      this.sessions.delete(token);
      worker?.[Symbol.dispose]?.();
    }
  }

  private async workspaceVfs() {
    if (!this.deps.getWorkspace) return undefined;
    try {
      return vfsFromWorkspace(await this.deps.getWorkspace());
    } catch {
      return undefined;
    }
  }
}

async function workerLoopback(): Promise<{ fetch(request: Request): Promise<Response> }> {
  const workers = (await import("cloudflare:workers")) as {
    exports?: { default?: { fetch(request: Request): Promise<Response> } };
  };
  const entry = workers.exports?.default;
  if (!entry || typeof entry.fetch !== "function") {
    throw new Error("node needs the worker's default export as a loopback. Export the worker fetch as default.");
  }
  return entry;
}
