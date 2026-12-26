import { buildWorkerCommands, selectFeatures } from "./commands.js";
import { DEFAULT_CONTAINER_IDLE_TIMEOUT_MS } from "./container-keeper.js";
import { ghShellModuleGroup } from "./gh/shell.js";
import { MOUNT_PATH } from "./node/limits.js";
import { createManifestHolder, type ManifestHolder } from "./node/manifest.js";
import { nodeShellModuleGroup } from "./node/modules.js";
import { createPackageMount } from "./node/package-mount.js";
import { defaultRegistry } from "./node/registry.js";
import type {
  ContainerBackendPassthrough,
  CreateMjolnirOptions,
  GhOptions,
  ShellModuleGroup,
} from "./types.js";

export interface DefaultShellModules {
  curl: ShellModuleGroup;
  jq: ShellModuleGroup;
  python: ShellModuleGroup;
  /** `SHELL_CORE_MODULES`, used to copy `shell.js` into `shell-base.js`. */
  core: ShellModuleGroup;
}

export interface MjolnirPlan {
  workerCommands: ReadonlySet<string>;
  workerBackendId: string;
  containerBackendId: string;
  timeoutMs: number;
  env: Record<string, string>;
  shell: {
    loader: unknown;
    workspace: CreateMjolnirOptions["host"];
    ctx: unknown;
    id: string;
    loaderId?: string;
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    egress: CreateMjolnirOptions["egress"];
    commands: ShellModuleGroup[];
  };
  container: ContainerBackendPassthrough & {
    container: CreateMjolnirOptions["container"];
    workspace: CreateMjolnirOptions["host"];
    id: string;
    egress: CreateMjolnirOptions["egress"];
  };
  workspace: Record<string, unknown>;
  node: {
    enabled: boolean;
    registry: string;
    holder: ManifestHolder;
  };
  gh: {
    enabled: boolean;
    wasmURL?: string;
    wasmExecSource?: string;
  };
}

function readGh(gh: GhOptions | undefined): {
  enabled: boolean;
  wasmURL?: string;
  wasmExecSource?: string;
} {
  if (gh === false || gh?.enabled === false) return { enabled: false };
  return { enabled: true, wasmURL: gh?.wasmURL, wasmExecSource: gh?.wasmExecSource };
}

function moduleOverride(
  value: ShellModuleGroup | false | undefined,
  fallback: ShellModuleGroup,
): ShellModuleGroup {
  if (typeof value === "object" && value !== null) return value;
  return fallback;
}

const NODE_PACKAGES_ERROR =
  "mjolnir: packages (an R2 bucket) is required for worker-side npm and node. " +
  "Bind the bucket in wrangler and pass it as packages, or pass node: false to run npm on the container.";

const GH_URL_ERROR =
  "mjolnir: gh.wasmURL is required. Build bin/gh.wasm with ./wasm/build.sh in " +
  "https://github.com/asgrdco/gh-cli (Go 1.27.5) and host it where this worker " +
  "can fetch it. Pass gh: false to leave gh off the worker shell.";

/**
 * Resolve defaults and customisation into backend options.
 * Module groups are injected so tests can use fakes; `createMjolnir`
 * passes the published `@cloudflare/computer` groups.
 */
export function assembleMjolnir(options: CreateMjolnirOptions, modules: DefaultShellModules): MjolnirPlan {
  const features = selectFeatures(options.commands);
  const gh = readGh(options.gh);
  const ghEnabled = features.gh && gh.enabled;
  const nodeEnabled = features.node && options.node !== false;
  const biomeEnabled = nodeEnabled && options.biome !== false;
  if (nodeEnabled && !options.packages) throw new Error(NODE_PACKAGES_ERROR);
  const registry = options.node ? (options.node.registry ?? defaultRegistry()) : defaultRegistry();
  const biomeOption = biomeEnabled
    ? {
        globs: options.biome && typeof options.biome === "object" ? options.biome.globs : undefined,
        changedOnly: options.biome && typeof options.biome === "object" ? options.biome.changedOnly : undefined,
      }
    : false;
  const holder = createManifestHolder();
  const removed = [
    ...(options.commands?.remove ?? []),
    ...(ghEnabled ? [] : ["gh"]),
    ...(nodeEnabled ? [] : ["npm", "npx", "node"]),
    ...(biomeEnabled ? [] : ["biome"]),
  ];
  const workerCommands = buildWorkerCommands({ ...options.commands, remove: removed });
  const override = options.commands?.override ?? {};
  const groups: ShellModuleGroup[] = [];

  if (features.curl) groups.push(moduleOverride(override.curl, modules.curl));
  if (features.jq) groups.push(moduleOverride(override.jq, modules.jq));
  if (features.python) groups.push(moduleOverride(override.python, modules.python));

  if (ghEnabled && typeof override.gh === "object" && override.gh !== null) {
    groups.push(override.gh);
  } else if (ghEnabled) {
    const wasmURL = gh.wasmURL;
    if (!wasmURL) throw new Error(GH_URL_ERROR);
    groups.push(
      ghShellModuleGroup(modules.core, {
        wasmURL,
        wasmExecSource: gh.wasmExecSource,
        includeGh: true,
        node: nodeEnabled ? { registry, workerCommands: [...workerCommands], biome: biomeOption } : undefined,
      }),
    );
  } else {
    groups.push(
      ghShellModuleGroup(modules.core, {
        wasmURL: "https://example.invalid/gh.wasm",
        includeGh: false,
        node: nodeEnabled ? { registry, workerCommands: [...workerCommands], biome: biomeOption } : undefined,
      }),
    );
  }

  if (nodeEnabled) groups.push(nodeShellModuleGroup());

  for (const group of options.commands?.add ?? []) groups.push(group);

  const workerBackendId = options.shell?.id ?? "worker-shell";
  const containerBackendId = options.containerOptions?.id ?? "container-shell";
  if (workerBackendId === containerBackendId) {
    throw new Error("mjolnir: shell.id and containerOptions.id must be different");
  }

  const egress = options.egress ?? { mode: "direct" as const };

  return {
    workerCommands,
    workerBackendId,
    containerBackendId,
    timeoutMs: options.containerIdleTimeoutMs ?? DEFAULT_CONTAINER_IDLE_TIMEOUT_MS,
    env: options.env ?? {},
    shell: {
      loader: options.loader,
      workspace: options.host,
      ctx: options.ctx,
      id: workerBackendId,
      loaderId: options.shell?.loaderId,
      compatibilityDate: options.shell?.compatibilityDate,
      compatibilityFlags: options.shell?.compatibilityFlags,
      egress: options.shell?.egress ?? egress,
      commands: groups,
    },
    container: {
      ...options.containerOptions,
      container: options.container,
      workspace: options.host,
      id: containerBackendId,
      egress: options.containerOptions?.egress ?? egress,
    },
    workspace: {
      ...options.workspace,
      storage: options.storage,
      mounts: {
        ...(nodeEnabled && options.packages
          ? {
              [MOUNT_PATH]: createPackageMount({
                bucket: options.packages,
                storage: options.storage,
                holder,
              }),
            }
          : {}),
        ...((options.workspace?.mounts as Record<string, unknown> | undefined) ?? {}),
      },
    },
    node: { enabled: nodeEnabled, registry, holder },
    gh: {
      enabled: ghEnabled && !(typeof override.gh === "object" && override.gh !== null),
      wasmURL: gh.wasmURL,
      wasmExecSource: gh.wasmExecSource,
    },
  };
}
