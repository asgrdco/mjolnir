import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { InMemoryFs } from "just-bash";

import { createLiveFs } from "../src/node/live-fs.js";
import type { FsBridge } from "../src/node/promise-fs.js";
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
