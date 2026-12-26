// Example host: one durable object owns the workspace, the Dynamic Worker
// shell, and the container. `alarm` and `/api` are required; see the README.
import { DurableObject } from "cloudflare:workers";

import {
  getWorkspace,
  WorkspaceProxy,
  WorkspaceServiceProxy,
  withWorkspace,
  type WorkspaceOptions,
} from "@cloudflare/computer";
import { withWorkspaceContainer } from "@cloudflare/computer/backends/container";
import { createMjolnir, type Mjolnir } from "@asgrd/mjolnir";

export { WorkspaceProxy, WorkspaceServiceProxy };

interface Env {
  LOADER: WorkerLoader;
  /** Shared R2 package cache. See the README for the key layout. */
  PACKAGES: R2Bucket;
  MjolnirAgent: DurableObjectNamespace;
  GH_TOKEN?: string;
  GITHUB_TOKEN?: string;
  GH_ENTERPRISE_TOKEN?: string;
  /** URL of gh.wasm. The host fetches it; it is not bundled. */
  GH_WASM_URL: string;
}

class MjolnirBase extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  readonly mjolnir: Mjolnir;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const token = env.GH_TOKEN ?? env.GITHUB_TOKEN ?? env.GH_ENTERPRISE_TOKEN;
    this.mjolnir = createMjolnir({
      ctx,
      storage: ctx.storage,
      loader: env.LOADER,
      host: { binding: "MjolnirAgent", id: ctx.id.toString(), name: ctx.id.name },
      container: () => this,
      getWorkspace: () => getWorkspace(this as never),
      env: token ? { GH_TOKEN: token } : undefined,
      gh: { wasmURL: env.GH_WASM_URL },
      packages: env.PACKAGES,
      // npm and native builds want a named size. The containers block
      // cannot set instance_type under durable_object scheduling.
      containerOptions: { name: "app", instance: "standard-2" },
    });
  }
}

export class MjolnirAgent extends withWorkspace(MjolnirBase, (self) => {
  return self.mjolnir.workspaceOptions as unknown as WorkspaceOptions;
}) {
  async alarm(): Promise<void> {
    await this.mjolnir.onContainerAlarm();
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === "mjolnir-node-fs") return this.mjolnir.handleFetch(request);
    if (url.pathname === "/api") return this.mjolnir.handleFetch(request);
    if (request.method === "POST" && url.pathname === "/exec") {
      const body = (await request.json()) as { command?: string };
      if (!body.command) return Response.json({ error: "command is required" }, { status: 400 });
      const result = await this.mjolnir.exec(body.command);
      return Response.json(result);
    }
    return new Response("POST /exec { command }", { status: 404 });
  }

  // AI SDK. `tools` is the object generateText / streamText expect.
  //
  //   import { generateText } from "ai";
  //   const { text } = await generateText({
  //     model,
  //     prompt,
  //     tools: this.mjolnir.bashTools(),
  //   });
  tools() {
    return this.mjolnir.bashTools();
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // node fs/promises and gh filesystem calls come back through this worker,
    // then to the object named by `id`. The dynamic worker's outbound is this
    // default export.
    if (url.hostname === "mjolnir-node-fs") {
      const raw = url.searchParams.get("id");
      if (!raw) return new Response("missing id", { status: 400 });
      return env.MjolnirAgent.get(env.MjolnirAgent.idFromString(raw)).fetch(request);
    }
    // gh GitHub API calls leave the on-demand worker through this outbound.
    // Inbound requests carry `cf`; those proxied fetches do not.
    if (!request.cf) return fetch(request);
    const name = url.searchParams.get("session") ?? "default";
    const id = env.MjolnirAgent.idFromName(name);
    return env.MjolnirAgent.get(id).fetch(request);
  },
} satisfies ExportedHandler<Env>;
