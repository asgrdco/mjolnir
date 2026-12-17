import { RpcTarget } from "cloudflare:workers";

import { decideBackend } from "../routing.js";
import type { MjolnirExecOptions, RouteDecision } from "../types.js";
import { saveManifest, type ManifestHolder, type ManifestStorage, type MountManifest } from "./manifest.js";
import type { RunInput, RunResult } from "./runtime.js";

interface DynamicLoader {
  load(code: {
    compatibilityDate: string;
    compatibilityFlags?: string[];
    mainModule: string;
    modules: Record<string, { js: string }>;
    env?: Record<string, unknown>;
    globalOutbound?: unknown;
  }): {
    getEntrypoint(): { fetch(request: Request): Promise<Response> };
    [Symbol.dispose]?: () => void;
  };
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
}

/**
 * Host half of `node` / `npm`. The shell worker calls these methods.
 * `runNode` loads the script on the durable object's Worker Loader, so the
 * shell does not need a nested loader binding.
 */
export class MjolnirRouter extends RpcTarget {
  constructor(private readonly deps: RouterDeps) {
    super();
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

  async runNode(request: { modules: Record<string, string>; input: RunInput; bridge?: unknown }): Promise<RunResult> {
    let worker: ReturnType<DynamicLoader["load"]> | undefined;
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

function egressOptions(egress: Egress | undefined): { globalOutbound?: unknown } {
  if (!egress || egress.mode === "direct") return {};
  if (egress.mode === "none") return { globalOutbound: null };
  return { globalOutbound: egress.gateway };
}
