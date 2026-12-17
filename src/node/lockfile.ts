export interface PlannedPackage {
  /** Path relative to the project, such as `node_modules/left-pad`. */
  path: string;
  name: string;
  version: string;
  resolved?: string;
  integrity?: string;
  bins?: Record<string, string>;
  optional: boolean;
  dev: boolean;
  /** Present when this package's files live inside another package's tarball. */
  inBundle: boolean;
  /** Workspace or `file:` target, relative to the project root. */
  link?: string;
}

export interface LockPlan {
  name?: string;
  version?: string;
  packages: PlannedPackage[];
}

interface LockPackage {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  bin?: string | Record<string, string>;
  optional?: boolean;
  dev?: boolean;
  inBundle?: boolean;
  link?: boolean;
}

function packageName(key: string, meta: LockPackage): string {
  if (meta.name) return meta.name;
  const parts = key.split("node_modules/");
  return parts[parts.length - 1] ?? key;
}

function binsOf(meta: LockPackage, fallbackName: string): Record<string, string> | undefined {
  if (!meta.bin) return undefined;
  if (typeof meta.bin === "string") {
    const base = fallbackName.split("/").pop() ?? fallbackName;
    return { [base]: meta.bin };
  }
  return { ...meta.bin };
}

function linkTarget(key: string, meta: LockPackage): string | undefined {
  if (!meta.link) return undefined;
  if (meta.resolved && !meta.resolved.includes("://")) {
    return meta.resolved.replace(/^file:/, "");
  }
  if (!key.startsWith("node_modules/")) return key;
  return undefined;
}

/**
 * Read a lockfile v2 or v3 `packages` map.
 * v1's nested `dependencies` tree is rejected: `npm ci` on the worker
 * needs the flat map so it can address every package without walking ranges.
 */
export function planLockfile(lock: unknown, options: { omitDev?: boolean } = {}): LockPlan {
  if (!lock || typeof lock !== "object") throw new Error("package-lock.json is not an object");
  const record = lock as { lockfileVersion?: number; packages?: Record<string, LockPackage>; name?: string; version?: string };
  if (!record.packages || typeof record.packages !== "object") {
    throw new Error("package-lock.json has no packages map. npm ci on the worker needs lockfileVersion 2 or 3.");
  }
  const root = record.packages[""] ?? {};
  const packages: PlannedPackage[] = [];
  for (const [key, meta] of Object.entries(record.packages)) {
    if (!key || !meta || typeof meta !== "object") continue;
    if (meta.dev && options.omitDev) continue;
    const name = packageName(key, meta);
    packages.push({
      path: key,
      name,
      version: meta.version ?? "",
      resolved: typeof meta.resolved === "string" ? meta.resolved : undefined,
      integrity: typeof meta.integrity === "string" ? meta.integrity : undefined,
      bins: binsOf(meta, name),
      optional: meta.optional === true,
      dev: meta.dev === true,
      inBundle: meta.inBundle === true,
      link: linkTarget(key, meta),
    });
  }
  return {
    name: root.name ?? record.name,
    version: root.version ?? record.version,
    packages,
  };
}

/** Parent package path for an `inBundle` entry, if the lockfile lists one. */
export function bundleParent(packages: readonly PlannedPackage[], path: string): PlannedPackage | undefined {
  let best: PlannedPackage | undefined;
  for (const pkg of packages) {
    if (pkg.path === path || pkg.link || pkg.inBundle) continue;
    if (!path.startsWith(`${pkg.path}/`)) continue;
    if (!best || pkg.path.length > best.path.length) best = pkg;
  }
  return best;
}
