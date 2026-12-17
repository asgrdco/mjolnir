import { bundleParent, planLockfile, type PlannedPackage } from "./lockfile.js";
import { manifestFilePath, upsertRoot, type MountEntry, type MountManifest } from "./manifest.js";
import { mountEntriesFromPlan } from "./mount.js";
import { fetchTarball, type FetchLike } from "./registry.js";
import { hasPackage, putPackage, type PackageBucket } from "./r2.js";
import { extractTarGz } from "./tar.js";
import type { HostFs } from "./host-fs.js";

export interface NpmCiOptions {
  fs: HostFs;
  bucket: PackageBucket;
  cwd: string;
  fetch?: FetchLike;
  omitDev?: boolean;
  /** Current manifest so other projects in the same workspace are kept. */
  manifest?: MountManifest;
}

export interface NpmCiResult {
  added: number;
  cached: number;
  manifest: MountManifest;
  warnings: string[];
}

function binsFromPackageJson(name: string, json: string | undefined): Record<string, string> | undefined {
  if (!json) return undefined;
  try {
    const doc = JSON.parse(json) as { bin?: string | Record<string, string> };
    if (!doc.bin) return undefined;
    if (typeof doc.bin === "string") {
      const base = name.split("/").pop() ?? name;
      return { [base]: doc.bin };
    }
    return { ...doc.bin };
  } catch {
    return undefined;
  }
}

async function storePackage(
  bucket: PackageBucket,
  pkg: PlannedPackage,
  fetchImpl: FetchLike,
): Promise<"cached" | "fetched"> {
  if (!pkg.integrity) throw new Error(`${pkg.name}@${pkg.version} has no integrity`);
  if (await hasPackage(bucket, pkg.integrity)) return "cached";
  if (!pkg.resolved || pkg.resolved.startsWith("file:")) {
    throw new Error(`${pkg.name}@${pkg.version} has no registry tarball`);
  }
  const bytes = await fetchTarball(pkg.resolved, pkg.integrity, fetchImpl);
  const extracted = await extractTarGz(bytes);
  const packageJson = extracted.find((entry) => entry.path === "package.json" && entry.data);
  const bins =
    pkg.bins ??
    binsFromPackageJson(pkg.name, packageJson?.data ? new TextDecoder().decode(packageJson.data) : undefined);
  pkg.bins = bins;
  await putPackage(bucket, pkg.integrity, extracted, {
    name: pkg.name,
    version: pkg.version,
    bins,
  });
  return "fetched";
}

/**
 * `npm ci`: make every registry package in the lockfile present in the R2
 * cache, then record a manifest. Package bytes are not written into the
 * workspace. Install scripts are not run.
 */
export async function npmCi(options: NpmCiOptions): Promise<NpmCiResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const lockPath = options.fs.resolvePath(options.cwd, "package-lock.json");
  if (!(await options.fs.exists(lockPath))) {
    throw new Error("The package-lock.json file was not found. Run npm ci from the project root.");
  }
  const lockText = await options.fs.readFile(lockPath);
  const plan = planLockfile(JSON.parse(lockText), { omitDev: options.omitDev });
  const packagePath = options.fs.resolvePath(options.cwd, "package.json");
  if (await options.fs.exists(packagePath)) {
    const pkg = JSON.parse(await options.fs.readFile(packagePath)) as { name?: string; version?: string };
    if (plan.name && pkg.name && plan.name !== pkg.name) {
      throw new Error(`package.json name ${pkg.name} does not match the lockfile (${plan.name})`);
    }
    if (plan.version && pkg.version && plan.version !== pkg.version) {
      throw new Error(`package.json version ${pkg.version} does not match the lockfile (${plan.version})`);
    }
  }

  const warnings: string[] = [];
  let added = 0;
  let cached = 0;
  const installed: Array<PlannedPackage & { subpath?: string }> = [];

  for (const pkg of plan.packages) {
    if (pkg.link) {
      installed.push(pkg);
      added += 1;
      continue;
    }
    if (pkg.inBundle) {
      const parent = bundleParent(plan.packages, pkg.path);
      if (!parent?.integrity) {
        warnings.push(`skipped bundled ${pkg.name}: parent package is not in the lockfile`);
        continue;
      }
      const inner = pkg.path.slice(parent.path.length + 1);
      installed.push({ ...pkg, integrity: parent.integrity, subpath: inner });
      continue;
    }
    try {
      const outcome = await storePackage(options.bucket, pkg, fetchImpl);
      if (outcome === "cached") cached += 1;
      else added += 1;
      installed.push(pkg);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (pkg.optional) {
        warnings.push(`optional ${pkg.name}@${pkg.version}: ${message}`);
        continue;
      }
      throw error;
    }
  }

  const entries: MountEntry[] = mountEntriesFromPlan(
    installed.map((pkg) => ({
      path: pkg.path,
      integrity: pkg.integrity,
      link: pkg.link,
      bins: pkg.bins,
      name: pkg.name,
      version: pkg.version,
      subpath: pkg.subpath,
    })),
  );
  const manifest = upsertRoot(options.manifest ?? { version: 1, roots: [] }, options.cwd, entries);
  await options.fs.mkdir(options.fs.resolvePath(options.cwd, ".mjolnir"), { recursive: true });
  await options.fs.writeFile(manifestFilePath(options.cwd), JSON.stringify(manifest));
  return { added: added + cached, cached, manifest, warnings };
}
