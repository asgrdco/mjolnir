import { ContainerBackend } from "@cloudflare/computer/backends/container";
import {
  SHELL_CORE_MODULES,
  WorkerShellBackend,
  type WorkerShellLoader,
} from "@cloudflare/computer/backends/worker-shell";
import curlModules from "@cloudflare/computer/shell/curl";
import jqModules from "@cloudflare/computer/shell/jq";
import pythonModules from "@cloudflare/computer/shell/python";

import { assembleMjolnir } from "./assemble.js";
import { bashTools, createBashTool } from "./bash-tool.js";
import { ContainerKeeper } from "./container-keeper.js";
import { seedBiomeCursor, vfsFromWorkspace } from "./node/biome-changed.js";
import { MjolnirRouter } from "./node/router.js";
import { decideBackend } from "./routing.js";
import { runRoutedCommand, type RoutedExec } from "./run.js";
import type {
  BashToolOptions,
  ContainerActivity,
  ContainerAlarmOutcome,
  ContainerApiLike,
  ContainerHostLike,
  CreateMjolnirOptions,
  MjolnirExecOptions,
  MjolnirExecResult,
  RouteDecision,
} from "./types.js";

export interface Mjolnir {
  /** Pass this to `withWorkspace`'s options callback. */
  readonly workspaceOptions: {
    storage: CreateMjolnirOptions["storage"];
    backends: [WorkerShellBackend, ContainerBackend];
  } & Record<string, unknown>;
  readonly shell: WorkerShellBackend;
  readonly containerBackend: ContainerBackend;
  /** Command names that stay on the worker shell. */
  readonly workerCommands: ReadonlySet<string>;
  decide(command: string): RouteDecision;
  exec(command: string, options?: MjolnirExecOptions): Promise<MjolnirExecResult>;
  /** One AI SDK `bash` tool. Use as `tools: { bash: mjolnir.bashTool() }`. */
  bashTool(options?: BashToolOptions): ReturnType<typeof createBashTool>;
  /** `tools` value for `generateText` / `streamText`. */
  bashTools(options?: BashToolOptions): { bash: ReturnType<typeof createBashTool> };
  /**
   * Forward the container dial-back. Returns 404 for anything other than
   * the computerd websocket on `/api` (and the http-gateway header path).
   */
  handleFetch(request: Request): Promise<Response>;
  /** Call from the durable object's `alarm()`. */
  onContainerAlarm(): Promise<ContainerAlarmOutcome>;
}

/**
 * Build a workspace whose shell is a Dynamic Worker, with a container
 * ready for commands the worker shell cannot run.
 *
 * Construct this in a base class, then pass `workspaceOptions` to
 * `withWorkspace`. `getWorkspace` is only called from `exec`, after the
 * mixin has stored the workspace.
 */
export function createMjolnir(options: CreateMjolnirOptions): Mjolnir {
  const plan = assembleMjolnir(options, {
    curl: curlModules,
    jq: jqModules,
    python: pythonModules,
    core: SHELL_CORE_MODULES,
  });
  const calls: {
    exec: (command: string, options: MjolnirExecOptions) => Promise<MjolnirExecResult>;
  } = {
    exec: async () => {
      throw new Error("mjolnir router is not ready");
    },
  };
  const routerNeeded = plan.node.enabled || plan.gh.enabled;
  const nodeRouter = routerNeeded
    ? new MjolnirRouter({
        workerCommands: plan.workerCommands,
        workerBackendId: plan.workerBackendId,
        containerBackendId: plan.containerBackendId,
        exec: (command, options) => calls.exec(command, options),
        loader: options.loader as ConstructorParameters<typeof MjolnirRouter>[0]["loader"],
        holder: plan.node.holder,
        storage: options.storage,
        egress: plan.shell.egress as ConstructorParameters<typeof MjolnirRouter>[0]["egress"],
        durableObjectId: options.host.id,
        getWorkspace: options.getWorkspace,
        gh:
          plan.gh.enabled && plan.gh.wasmURL
            ? { wasmURL: plan.gh.wasmURL, wasmExecSource: plan.gh.wasmExecSource }
            : undefined,
      })
    : undefined;
  const loader = nodeRouter
    ? wrapShellLoader(plan.shell.loader as WorkerShellLoader, nodeRouter, options.packages)
    : (plan.shell.loader as WorkerShellLoader);
  const shell = new WorkerShellBackend({
    loader,
    workspace: plan.shell.workspace,
    ctx: plan.shell.ctx,
    id: plan.shell.id,
    loaderId: plan.shell.loaderId,
    compatibilityDate: plan.shell.compatibilityDate,
    compatibilityFlags: plan.shell.compatibilityFlags,
    egress: plan.shell.egress,
    commands: plan.shell.commands,
  });
  const containerBackend = new ContainerBackend({
    ...(plan.container as unknown as ConstructorParameters<typeof ContainerBackend>[0]),
    container: plan.container.container as unknown as ConstructorParameters<
      typeof ContainerBackend
    >[0]["container"],
    workspace: plan.container.workspace,
  });
  const keeper = new ContainerKeeper({
    timeoutMs: plan.timeoutMs,
    now: options.now ?? Date.now,
    activity: options.containerActivity ?? activityFrom(options),
    storage: options.storage,
  });
  const biomeEnabled = plan.node.enabled && options.biome !== false;
  const runtime: RoutedExec = {
    async exec(command, execOptions) {
      const workspace = await options.getWorkspace();
      if (biomeEnabled) await seedWorkspaceBiomeCursor(workspace, options.storage);
      const runtimeWorkspace = workspace as {
        runtime: {
          exec(
            command: string,
            options: object,
          ): Promise<{ result(): Promise<{ stdout: string; stderr: string; exitCode: number }> }>;
        };
      };
      const result = await (await runtimeWorkspace.runtime.exec(command, execOptions)).result();
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
  };

  const mjolnir: Mjolnir = {
    workspaceOptions: {
      ...plan.workspace,
      storage: options.storage,
      backends: [shell, containerBackend],
    },
    shell,
    containerBackend,
    workerCommands: plan.workerCommands,
    decide(command) {
      return decideBackend(command, plan.workerCommands, {
        workerBackendId: plan.workerBackendId,
        containerBackendId: plan.containerBackendId,
      });
    },
    exec(command, execOptions) {
      return runRoutedCommand({
        command,
        execOptions,
        workerCommands: plan.workerCommands,
        workerBackendId: plan.workerBackendId,
        containerBackendId: plan.containerBackendId,
        env: plan.env,
        keeper,
        runtime,
      });
    },
    bashTool(toolOptions) {
      return createBashTool(this, toolOptions);
    },
    bashTools(toolOptions) {
      return bashTools(this, toolOptions);
    },
    handleFetch(request) {
      if (new URL(request.url).hostname === "mjolnir-node-fs") {
        if (!nodeRouter) return Promise.resolve(new Response("gh/node host is disabled", { status: 404 }));
        return nodeRouter.hostFetch(request);
      }
      return containerBackend.handleFetch(request);
    },
    onContainerAlarm() {
      return keeper.onAlarm();
    },
  };
  calls.exec = (command, execOptions) => mjolnir.exec(command, execOptions);
  return mjolnir;
}

function wrapShellLoader(
  loader: WorkerShellLoader,
  router: MjolnirRouter,
  packages: CreateMjolnirOptions["packages"],
): WorkerShellLoader {
  return {
    get(name, getCode) {
      return loader.get(name, async () => {
        const code = await getCode();
        return {
          ...code,
          env: {
            ...(code.env ?? {}),
            MJOLNIR: router,
            PACKAGES: packages,
          },
        };
      });
    },
  };
}

function activityFrom(options: CreateMjolnirOptions): ContainerActivity {
  return {
    async status() {
      const api = await workspaceContainer(options);
      const status = await api.status();
      return { running: status.running };
    },
    async setInactivityTimeout(durationMs) {
      const api = await workspaceContainer(options);
      await api.setInactivityTimeout(durationMs);
    },
    async destroy(reason) {
      const container = (options.ctx as { container?: { destroy(reason?: unknown): void | Promise<void> } | null })
        .container;
      if (!container) {
        throw new Error(
          "mjolnir: ctx.container is missing. Enable the container on this durable object, or pass containerActivity.",
        );
      }
      await container.destroy(reason);
    },
  };
}

async function workspaceContainer(options: CreateMjolnirOptions): Promise<ContainerApiLike> {
  const holder: ContainerHostLike = await options.container();
  return holder.getWorkspaceContainer();
}

async function seedWorkspaceBiomeCursor(
  workspace: unknown,
  storage: CreateMjolnirOptions["storage"],
): Promise<void> {
  const vfs = vfsFromWorkspace(workspace);
  if (!vfs) return;
  try {
    await seedBiomeCursor(vfs, storage);
  } catch {
    // A missing cursor still falls back to a matching-file scan on first Biome.
  }
}
