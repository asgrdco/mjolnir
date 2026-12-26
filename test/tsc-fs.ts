import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import { InMemoryFs } from "just-bash";

import { integrityOf } from "../src/node/integrity.js";
import { createLiveFs } from "../src/node/live-fs.js";
import type { MountManifest } from "../src/node/manifest.js";
import { npmCi } from "../src/node/npm-ci.js";
import type { FsBridge } from "../src/node/promise-fs.js";
import type { PackageBucket } from "../src/node/r2.js";
import { packTarGz } from "../src/node/tar.js";
import { memoryBucket } from "./memory-bucket.js";

const execFileAsync = promisify(execFile);
const CACHE = new URL("../node_modules/.cache/typescript-6.0.3", import.meta.url).pathname;

let ready: Promise<string> | undefined;

/** Unpack TypeScript 6.0.3 without installing its `tsc` bin over the repo compiler. */
export function typescript603Root(): Promise<string> {
  ready ??= unpackTypescript603();
  return ready;
}

async function unpackTypescript603(): Promise<string> {
  if (await complete(CACHE)) return CACHE;
  await rm(CACHE, { recursive: true, force: true });
  const tmp = `${CACHE}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  try {
    const packed = await execFileAsync("npm", ["pack", "typescript@6.0.3", "--pack-destination", tmp], {
      cwd: tmp,
    });
    const tarball = packed.stdout.trim().split("\n").pop() ?? "typescript-6.0.3.tgz";
    await execFileAsync("tar", ["-xzf", tarball, "-C", tmp, "--strip-components=1"], { cwd: tmp });
    await mkdir(join(CACHE, ".."), { recursive: true });
    try {
      await rename(tmp, CACHE);
    } catch {
      if (!(await complete(CACHE))) throw new Error("failed to unpack typescript@6.0.3");
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return CACHE;
}

async function complete(root: string): Promise<boolean> {
  try {
    await stat(join(root, "lib/_tsc.js"));
    await stat(join(root, "lib/lib.d.ts"));
    await stat(join(root, "package.json"));
    return true;
  } catch {
    return false;
  }
}

/** Copy the JS TypeScript 6.0.3 lib into an in-memory workspace. */
export async function workspaceWithTypescript(
  extra: Record<string, string> = {},
  options: { lib?: boolean } = {},
): Promise<{ fs: InMemoryFs; bridge: FsBridge }> {
  const files: Record<string, string> = {
    "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
    ...extra,
  };
  const pkgRoot = await typescript603Root();
  files["/workspace/node_modules/typescript/package.json"] = await readFile(join(pkgRoot, "package.json"), "utf8");
  files["/workspace/node_modules/typescript/lib/_tsc.js"] = await readFile(join(pkgRoot, "lib/_tsc.js"), "utf8");
  files["/workspace/node_modules/typescript/lib/tsc.js"] = await readFile(join(pkgRoot, "lib/tsc.js"), "utf8");
  files["/workspace/node_modules/typescript/bin/tsc"] = await readFile(join(pkgRoot, "bin/tsc"), "utf8");
  if (options.lib !== false) {
    await copyLib(pkgRoot, files);
  }
  const fs = new InMemoryFs(files);
  const live = createLiveFs({
    fs,
    bucket: memoryBucket(),
    manifest: { version: 1, roots: [] },
  });
  return { fs, bridge: live };
}

async function copyLib(pkgRoot: string, files: Record<string, string>): Promise<void> {
  const lib = join(pkgRoot, "lib");
  for (const name of await readdir(lib)) {
    const full = join(lib, name);
    const info = await stat(full);
    if (info.isFile() && (name.startsWith("lib.") || name === "typesMap.json")) {
      files[`/workspace/node_modules/typescript/lib/${name}`] = await readFile(full, "utf8");
    }
    if (info.isDirectory()) {
      for (const child of await readdir(full)) {
        const childFull = join(full, child);
        if ((await stat(childFull)).isFile()) {
          files[`/workspace/node_modules/typescript/lib/${name}/${child}`] = await readFile(childFull, "utf8");
        }
      }
    }
  }
}

/** Install packages into the R2 cache. `ctx.fs` does not receive package bytes. */
export async function workspaceWithR2Packages(
  extra: Record<string, string>,
  packages: Array<{ name: string; version: string; files: Array<{ path: string; data: string }> }>,
): Promise<{ fs: InMemoryFs; bridge: FsBridge; bucket: PackageBucket; manifest: MountManifest }> {
  const archives = new Map<string, { bytes: Uint8Array; integrity: string }>();
  const lockPackages: Record<string, { version: string; resolved: string; integrity: string; bin?: Record<string, string> }> = {};
  for (const pkg of packages) {
    const bytes = await packTarGz(
      pkg.files.map((file) => ({ name: `package/${file.path}`, data: new TextEncoder().encode(file.data) })),
    );
    const integrity = integrityOf(bytes);
    const resolved = `https://registry.example/${pkg.name.replace("/", "-")}.tgz`;
    archives.set(resolved, { bytes, integrity });
    lockPackages[`node_modules/${pkg.name}`] = {
      version: pkg.version,
      resolved,
      integrity,
      ...(pkg.name === "typescript" ? { bin: { tsc: "bin/tsc" } } : {}),
    };
  }
  const fs = new InMemoryFs({
    "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
    "/workspace/package-lock.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "1.0.0" },
        ...lockPackages,
      },
    }),
    ...extra,
  });
  const bucket = memoryBucket();
  const installed = await npmCi({
    fs,
    bucket,
    cwd: "/workspace",
    fetch: async (url) => {
      const hit = archives.get(String(url));
      if (!hit) return new Response("missing", { status: 404 });
      return new Response(hit.bytes);
    },
  });
  const live = createLiveFs({ fs, bucket, manifest: installed.manifest });
  return { fs, bridge: live, bucket, manifest: installed.manifest };
}

export async function typescript603Files(): Promise<Array<{ path: string; data: string }>> {
  const root = await typescript603Root();
  const files: Array<{ path: string; data: string }> = [];
  await collectFiles(root, root, files);
  return files;
}

async function collectFiles(
  root: string,
  dir: string,
  files: Array<{ path: string; data: string }>,
): Promise<void> {
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const info = await stat(full);
    if (info.isDirectory()) await collectFiles(root, full, files);
    else files.push({ path: relative(root, full).split("\\").join("/"), data: await readFile(full, "utf8") });
  }
}

export function compileCompiler(source: string) {
  return new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    "process",
    "Buffer",
    "console",
    source,
  ) as (...args: unknown[]) => unknown;
}
