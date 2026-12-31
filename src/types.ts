import type { WorkspaceEgressPolicy } from "@cloudflare/computer/backends/worker-shell";

import type { PackageBucket } from "./node/r2.js";

/**
 * One Worker Loader module group. The same shape
 * `@cloudflare/computer` uses for `WorkerShellBackend`'s `commands`.
 */
export type ShellModuleGroup = Readonly<Record<string, { readonly js: string }>>;

/** Durable Object storage methods the idle timer uses. */
export interface MjolnirStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<boolean | void>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/**
 * The durable object the shell dials back through, and the container
 * `destroy()` lives on when this object owns the container.
 */
export interface MjolnirContext {
  container?: {
    destroy(reason?: unknown): void | Promise<void>;
  } | null;
  exports?: {
    WorkspaceServiceProxy?: (opts: { props: { binding: string; id: string; name?: string } }) => unknown;
  };
}

/** Identifies the durable object that owns the workspace. */
export interface MjolnirHost {
  /** Wrangler durable object binding name. */
  binding: string;
  /** `ctx.id.toString()`. */
  id: string;
  /** `ctx.id.name`, when the object was addressed by name. */
  name?: string;
}

/**
 * Idle-timeout control for the container. The default uses
 * `container().getWorkspaceContainer()` for status and
 * `setInactivityTimeout`, and `ctx.container.destroy()` to tear the
 * container down. Pass this when the container lives on another
 * durable object.
 */
export interface ContainerActivity {
  status(): Promise<{ running: boolean }>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  destroy(reason: string): Promise<void>;
}

/** What the router decided for one script. */
export interface RouteDecision {
  /** Backend id to pass to `workspace.runtime.exec`. */
  backend: string;
  /** Which side runs the whole script. */
  target: "worker" | "container";
  /**
   * `worker` — every command is in the worker set.
   * `unsupported-command` — a static command is outside that set, so the
   * whole script runs on the container.
   * `dynamic-command` — a command word, or a `bash` / `sh` / `source`
   * script, could not be resolved statically.
   * `parse-error` — just-bash could not parse the script.
   */
  reason: "worker" | "unsupported-command" | "dynamic-command" | "parse-error";
  /** Static command words that are not in the worker set. */
  unsupported: readonly string[];
}

/** Add, remove, or override worker-shell commands. */
export interface CommandCustomization {
  /**
   * Command names the router should treat as unsupported, so the script
   * runs on the container. Removing `curl`, `jq`, `gh`, `python`, or
   * `python3` also drops that module group. Removing `python` or
   * `python3` drops both names: they are one feature.
   */
  remove?: readonly string[];
  /**
   * Extra command names the worker shell can run. Pair these with `add`
   * when the group implements commands the defaults do not know about.
   * Names here win over `remove`.
   */
  worker?: readonly string[];
  /**
   * Module groups appended after the defaults. Later keys win, so a
   * group can replace `mjolnir-user-commands.js` (export
   * `extraCommands()`) or `shell.js`.
   */
  add?: readonly ShellModuleGroup[];
  /**
   * Replace a default module group. `false` removes it, the same as
   * listing the command in `remove`.
   */
  override?: {
    curl?: ShellModuleGroup | false;
    jq?: ShellModuleGroup | false;
    python?: ShellModuleGroup | false;
    gh?: ShellModuleGroup | false;
    /** `false` drops `npm`, `npx`, `node`, `tsc`, and `biome` together. */
    node?: ShellModuleGroup | false;
  };
}

/** Worker-side Biome options, or `false` to leave `biome` on the container. */
export type BiomeOptions =
  | false
  | {
      /** Glob patterns used to detect Biome input files. */
      globs?: string[];
      /**
       * When true (the default), `format` / `lint` / `check` with no paths
       * run only on matching files whose workspace `rev` is newer than the
       * last Biome cursor. Setup records that cursor on an empty workspace.
       * A missing cursor still falls back to every matching file.
       * `biome ci` still scans every matching file.
       * Pass `.` or explicit paths to ignore the cursor.
       */
      changedOnly?: boolean;
    };

/** Where to fetch the `gh` wasm build, or `false` to leave `gh` off the worker. */
export type GhOptions =
  | false
  | {
      /** Set false to leave `gh` off the worker shell. */
      enabled?: boolean;
      /**
       * URL the host fetches `gh.wasm` from. Required when `gh` is
       * enabled, unless `commands.override.gh` supplies the group.
       * The bytes are compiled by the Worker Loader, not by
       * `WebAssembly.compile` inside an isolate.
       */
      wasmURL?: string;
      /**
       * Go `wasm_exec.js` source. Defaults to the go1.27.5 runtime, which
       * matches gh-cli's `toolchain go1.27.5`. Override when the wasm was
       * built with a different Go.
       */
      wasmExecSource?: string;
    };

export interface MjolnirExecOptions {
  cwd?: string;
  /** Merged over the workspace env. Keys here win. */
  env?: Record<string, string>;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  /**
   * Skip the router. `"worker"` or `"container"`, or a raw backend id.
   */
  backend?: "worker" | "container" | (string & {});
}

export interface MjolnirExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Backend id that ran the script. */
  backend: string;
  /** Router decision before any `backend` override. */
  decision: RouteDecision;
  /**
   * Set when the container ran the script. `reuse` means a live container
   * was still inside its idle window. `start` means the backend had to
   * launch one (none was running, or the idle window had elapsed).
   */
  container?: "reuse" | "start";
}

export type ContainerAlarmOutcome = "destroyed" | "rescheduled" | "busy" | "idle";

export interface BashToolOptions {
  /** Replaces the default description shown to the model. */
  description?: string;
}

/**
 * Options that are not the computer package's own backend fields.
 * Backend-specific fields are passed through `shell` and `container`.
 */
export interface CreateMjolnirOptions {
  /** Durable Object storage for the workspace and the idle-timer record. */
  storage: MjolnirStorage;
  /**
   * Host context. `WorkerShellBackend` reads `ctx.exports`, and the
   * default container teardown calls `ctx.container.destroy()`.
   */
  ctx: unknown;
  /** Worker Loader binding (`env.LOADER`). */
  loader: unknown;
  /** Durable object the shell and the container dial back to. */
  host: MjolnirHost;
  /**
   * Returns the container host (`withWorkspaceContainer`). Same-object
   * deployments pass `() => this`.
   */
  container: () => ContainerHostLike | Promise<ContainerHostLike>;
  /**
   * Called on each exec to reach the Workspace `withWorkspace` constructed.
   * Do not call it from inside the `withWorkspace` options callback.
   */
  getWorkspace: () => Promise<unknown> | unknown;

  /**
   * Environment for every exec. `gh` reads `GH_TOKEN`, `GITHUB_TOKEN`, or
   * `GH_ENTERPRISE_TOKEN` from here.
   */
  env?: Record<string, string>;
  /**
   * Egress for both backends when `shell.egress` / `container.egress`
   * is omitted. Defaults to `{ mode: "direct" }` so `curl`, `gh`, and
   * the wasm download can use the network.
   */
  egress?: WorkspaceEgressPolicy;
  /** `gh` wasm location. Enabled by default; pass `false` to turn it off. */
  gh?: GhOptions;
  /**
   * Shared R2 bucket for the npm package cache. Required when `npm` / `node`
   * stay on the worker. Pass `node: false` to leave them on the container.
   */
  packages?: PackageBucket;
  /**
   * Worker-side `npm ci`, `npm run`, `npx`, and `node`. Enabled when
   * `packages` is set. `false` sends those commands to the container.
   */
  node?: false | { registry?: string };
  /**
   * Worker-side Biome. Enabled with `node`. `false` leaves `biome` on the
   * container. `globs` selects which workspace files count as Biome inputs.
   * `changedOnly` (default true) runs path-less commands on matching files
   * whose Durable Object `vfs_nodes.rev` is newer than the stored cursor.
   * Setup records that cursor before the first files are written.
   */
  biome?: false | { globs?: string[]; changedOnly?: boolean };
  commands?: CommandCustomization;
  /**
   * Extra `WorkerShellBackend` options. `loader`, `workspace`, `ctx`,
   * `commands`, and `source` are owned by mjolnir.
   */
  shell?: {
    id?: string;
    loaderId?: string;
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    egress?: WorkspaceEgressPolicy;
  };
  /**
   * Extra `ContainerBackend` options. `container` and `workspace` are
   * owned by mjolnir.
   */
  containerOptions?: ContainerBackendPassthrough;
  /** Extra `Workspace` options. `storage` and `backends` are owned by mjolnir. */
  workspace?: Record<string, unknown>;
  /**
   * How long the container stays up after the last command it ran.
   * Defaults to five minutes. `0` means the next container command
   * always starts a fresh one.
   */
  containerIdleTimeoutMs?: number;
  /** Clock for the idle deadline. Defaults to `Date.now`. */
  now?: () => number;
  /** Replaces the default container status / timeout / destroy hooks. */
  containerActivity?: ContainerActivity;
}

/** Subset of `ContainerBackend` options callers may forward. */
export interface ContainerBackendPassthrough {
  id?: string;
  egress?: WorkspaceEgressPolicy;
  egressHost?: string;
  containerPort?: number;
  containerEnv?: Record<string, string>;
  connectTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  ignore?: readonly string[];
  restartAttempts?: number;
  healthProbeTimeoutMs?: number;
  healthRetryInitialDelayMs?: number;
  healthRetryMaxDelayMs?: number;
  name?: string;
  instance?: ContainerInstanceSize;
  launch?: Record<string, unknown>;
}

export type ContainerInstanceSize =
  | "lite"
  | "basic"
  | "standard-1"
  | "standard-2"
  | "standard-3"
  | "standard-4";

/** Anything with `getWorkspaceContainer()`, including a container-enabled durable object. */
export interface ContainerHostLike {
  getWorkspaceContainer(): ContainerApiLike | Promise<ContainerApiLike>;
}

export interface ContainerApiLike {
  status(): Promise<{ running: boolean }>;
  setInactivityTimeout(durationMs: number): Promise<void>;
}
