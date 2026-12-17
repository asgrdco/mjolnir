/** Reported by `node -v` and `process.version`. The container image tracks Node 22. */
export const NODE_VERSION = "22.21.1";

export const NPM_VERSION = "10.9.2";

/**
 * Dynamic Workers reject a module graph at 64 MiB. Stay under that so the
 * runtime, the launcher, and the script still fit. The computerplease
 * shims hit this ceiling once a bundle pulled in thousands of modules.
 */
export const WORKER_MODULE_BUDGET = 60 * 1024 * 1024;

/** Bytes of package files copied into one node snapshot. The rest stay readable asynchronously through the bridge. */
export const SNAPSHOT_BYTE_BUDGET = 32 * 1024 * 1024;

/** One extracted package. Larger tarballs are refused rather than buffered whole. */
export const PACKAGE_BYTE_BUDGET = 64 * 1024 * 1024;

export const WORKSPACE_ROOT = "/workspace";

export const MOUNT_PATH = "/workspace/node_modules";

export const MANIFEST_STORAGE_KEY = "mjolnir:node-mount";

export const MANIFEST_FILENAME = ".mjolnir/node-mount.json";

/**
 * Worker Loader id for the QuickJS node isolate. `get` with a constant id
 * reuses the isolate and the wasm module cached on its global. Eviction
 * drops that cache; the next command instantiates again. Filesystem state
 * is not stored there.
 */
export const QUICKJS_WORKER_ID = "mjolnir-quickjs-node";

export type NodeFsBackend = "snapshot" | "quickjs";

/**
 * Snapshot is the default. On a warm in-process run it is about 4× a small
 * script, 6× a 40-file read/write loop, and 7× a 40-module require chain
 * compared with QuickJS. `quickjs` is the live filesystem: sync reads see
 * writes made while the process is running.
 */
export const DEFAULT_NODE_BACKEND: NodeFsBackend = "snapshot";
