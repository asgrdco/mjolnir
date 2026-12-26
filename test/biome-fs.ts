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
const CACHE = new URL("../node_modules/.cache/biome-2.6.12", import.meta.url).pathname;

export interface BiomeInstall {
  wasm: Uint8Array;
  glue: string;
  wasmPackageJson: string;
  biomePackageJson: string;
  biomeBin: string;
}

let ready: Promise<BiomeInstall> | undefined;

export function biome2612(): Promise<BiomeInstall> {
  ready ??= unpackBiome();
  return ready;
}

async function unpackBiome(): Promise<BiomeInstall> {
  if (await complete(CACHE)) return readInstall(CACHE);
  await rm(CACHE, { recursive: true, force: true });
  const tmp = `${CACHE}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  try {
    await execFileAsync("npm", ["pack", "@biomejs/wasm-bundler@2.6.12", "@biomejs/biome@2.6.12", "--pack-destination", tmp], {
      cwd: tmp,
    });
    await mkdir(join(tmp, "wasm"), { recursive: true });
    await mkdir(join(tmp, "biome"), { recursive: true });
    await execFileAsync("tar", ["-xzf", "biomejs-wasm-bundler-2.6.12.tgz", "-C", join(tmp, "wasm"), "--strip-components=1"], {
      cwd: tmp,
    });
    await execFileAsync("tar", ["-xzf", "biomejs-biome-2.6.12.tgz", "-C", join(tmp, "biome"), "--strip-components=1"], { cwd: tmp });
    await mkdir(join(CACHE, ".."), { recursive: true });
    try {
      await rename(tmp, CACHE);
    } catch {
      if (!(await complete(CACHE))) throw new Error("failed to unpack biome@2.6.12");
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return readInstall(CACHE);
}

async function complete(root: string): Promise<boolean> {
  try {
    await stat(join(root, "wasm/biome_wasm_bg.wasm"));
    await stat(join(root, "wasm/biome_wasm_bg.js"));
    await stat(join(root, "biome/package.json"));
    return true;
  } catch {
    return false;
  }
}

async function readInstall(root: string): Promise<BiomeInstall> {
  return {
    wasm: new Uint8Array(await readFile(join(root, "wasm/biome_wasm_bg.wasm"))),
    glue: await readFile(join(root, "wasm/biome_wasm_bg.js"), "utf8"),
    wasmPackageJson: await readFile(join(root, "wasm/package.json"), "utf8"),
    biomePackageJson: await readFile(join(root, "biome/package.json"), "utf8"),
    biomeBin: await readFile(join(root, "biome/bin/biome"), "utf8"),
  };
}

export async function workspaceWithBiome(
  extra: Record<string, string> = {},
): Promise<{ fs: InMemoryFs; bridge: FsBridge; install: BiomeInstall }> {
  const install = await biome2612();
  const fs = new InMemoryFs({
    "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
    "/workspace/node_modules/@biomejs/wasm-bundler/package.json": install.wasmPackageJson,
    "/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.js": install.glue,
    "/workspace/node_modules/@biomejs/biome/package.json": install.biomePackageJson,
    "/workspace/node_modules/@biomejs/biome/bin/biome": install.biomeBin,
    ...extra,
  });
  await fs.writeFile("/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm", install.wasm);
  const live = createLiveFs({
    fs,
    bucket: memoryBucket(),
    manifest: { version: 1, roots: [] },
  });
  return { fs, bridge: live, install };
}

export async function workspaceWithR2Biome(
  extra: Record<string, string>,
): Promise<{ fs: InMemoryFs; bridge: FsBridge; bucket: PackageBucket; manifest: MountManifest; install: BiomeInstall }> {
  const install = await biome2612();
  const packages = [
    {
      name: "@biomejs/wasm-bundler",
      version: "2.6.12",
      files: [
        { path: "package.json", data: install.wasmPackageJson },
        { path: "biome_wasm_bg.js", data: install.glue },
        { path: "biome_wasm_bg.wasm", data: install.wasm },
      ],
    },
    {
      name: "@biomejs/biome",
      version: "2.6.12",
      files: [
        { path: "package.json", data: install.biomePackageJson },
        { path: "bin/biome", data: install.biomeBin },
      ],
      bin: { biome: "bin/biome" },
    },
  ];
  const archives = new Map<string, { bytes: Uint8Array; integrity: string }>();
  const lockPackages: Record<string, { version: string; resolved: string; integrity: string; bin?: Record<string, string> }> = {};
  for (const pkg of packages) {
    const bytes = await packTarGz(
      pkg.files.map((file) => ({
        name: `package/${file.path}`,
        data: typeof file.data === "string" ? new TextEncoder().encode(file.data) : file.data,
      })),
    );
    const integrity = integrityOf(bytes);
    const resolved = `https://registry.example/${pkg.name.replace("/", "-")}.tgz`;
    archives.set(resolved, { bytes, integrity });
    lockPackages[`node_modules/${pkg.name}`] = {
      version: pkg.version,
      resolved,
      integrity,
      ...(pkg.bin ? { bin: pkg.bin } : {}),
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
  return { fs, bridge: live, bucket, manifest: installed.manifest, install };
}

let instantiated: Promise<{ api: Awaited<ReturnType<typeof loadGlue>>; memoryBytes: number }> | undefined;

export function instantiateBiome(install: BiomeInstall) {
  instantiated ??= instantiateOnce(install);
  return instantiated;
}

async function loadGlue(install: BiomeInstall) {
  return import(`data:text/javascript;base64,${Buffer.from(install.glue).toString("base64")}`);
}

async function instantiateOnce(install: BiomeInstall) {
  const glue = await loadGlue(install);
  const module = await WebAssembly.compile(install.wasm);
  const instance = await WebAssembly.instantiate(module, { "./biome_wasm_bg.js": glue });
  glue.__wbg_set_wasm(instance.exports);
  instance.exports.__wbindgen_start();
  return { api: glue, memoryBytes: instance.exports.memory.buffer.byteLength };
}

export async function biomeWasmFiles(): Promise<Array<{ path: string; data: string | Uint8Array }>> {
  const install = await biome2612();
  const root = join(CACHE, "wasm");
  const files: Array<{ path: string; data: string | Uint8Array }> = [];
  await collectFiles(root, root, files);
  files.push({ path: "package.json", data: install.wasmPackageJson });
  return files;
}

async function collectFiles(
  root: string,
  dir: string,
  files: Array<{ path: string; data: string | Uint8Array }>,
): Promise<void> {
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const info = await stat(full);
    if (info.isDirectory()) await collectFiles(root, full, files);
    else if (name.endsWith(".wasm")) files.push({ path: relative(root, full).split("\\").join("/"), data: new Uint8Array(await readFile(full)) });
    else files.push({ path: relative(root, full).split("\\").join("/"), data: await readFile(full, "utf8") });
  }
}
