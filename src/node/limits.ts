/** Reported by `node -v` and `process.version`. The container image tracks Node 22. */
export const NODE_VERSION = "22.21.1";

export const NPM_VERSION = "10.9.2";

/**
 * Dynamic Workers reject a module graph at 64 MiB. Stay under that so the
 * runtime, the launcher, and the script still fit. The computerplease
 * shims hit this ceiling once a bundle pulled in thousands of modules.
 */
export const WORKER_MODULE_BUDGET = 60 * 1024 * 1024;

/** One extracted package. Larger tarballs are refused rather than buffered whole. */
export const PACKAGE_BYTE_BUDGET = 64 * 1024 * 1024;

/** Hostname the node worker fetches for live `fs/promises` calls. */
export const NODE_FS_HOST = "mjolnir-node-fs";

export const WORKSPACE_ROOT = "/workspace";

export const MOUNT_PATH = "/workspace/node_modules";

export const MANIFEST_STORAGE_KEY = "mjolnir:node-mount";

export const MANIFEST_FILENAME = ".mjolnir/node-mount.json";

/** Largest `fs/promises` payload one worker message carries. */
export const FS_MESSAGE_BYTES = 1024 * 1024;
