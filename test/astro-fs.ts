import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createLiveFs } from "../src/node/live-fs.js";
import type { FsBridge } from "../src/node/promise-fs.js";
import { memoryBucket } from "./memory-bucket.js";

const execFileAsync = promisify(execFile);
export const ASTRO_FIXTURE_CACHE = new URL("../node_modules/.cache/astro-fixture", import.meta.url).pathname;
const FIXTURE_SRC = new URL("./fixtures/astro-site", import.meta.url).pathname;

export async function ensureAstroFixture(): Promise<string> {
  if (await complete(ASTRO_FIXTURE_CACHE)) return ASTRO_FIXTURE_CACHE;
  await rm(ASTRO_FIXTURE_CACHE, { recursive: true, force: true });
  await mkdir(ASTRO_FIXTURE_CACHE, { recursive: true });
  await writeFixtureSources(ASTRO_FIXTURE_CACHE);
  await execFileAsync("npm", ["install", "--force", "--no-fund", "--no-audit"], { cwd: ASTRO_FIXTURE_CACHE });
  await execFileAsync(
    "npm",
    ["install", "--force", "--no-fund", "--no-audit", "@astrojs/compiler-binding-wasm32-wasi@0.5.2", "@rolldown/workerd@0.1.0", "lightningcss-wasm@1.33.0"],
    { cwd: ASTRO_FIXTURE_CACHE },
  );
  return ASTRO_FIXTURE_CACHE;
}

export async function nativeAstroBuild(root: string): Promise<void> {
  await rm(join(root, "dist"), { recursive: true, force: true });
  await rm(join(root, "node_modules/.astro"), { recursive: true, force: true });
  await rm(join(root, ".astro"), { recursive: true, force: true });
  await execFileAsync("npx", ["astro", "build"], {
    cwd: root,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1", NODE_ENV: "production", DEV: "" },
  });
}

export function diskBridge(root: string): FsBridge {
  const fs = diskFs(root);
  return createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
}

async function complete(root: string): Promise<boolean> {
  try {
    await stat(join(root, "node_modules/astro/package.json"));
    await stat(join(root, "node_modules/@asgrd/site/dist/astro/files.js"));
    await stat(join(root, "node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm"));
    await stat(join(root, "node_modules/@rolldown/workerd/dist/rolldown-binding.wasm32-emscripten.wasm"));
    await stat(join(root, "node_modules/lightningcss-wasm/lightningcss_node.wasm"));
    await stat(join(root, "src/pages/index.astro"));
    await stat(join(root, "src/pages/404.astro"));
    await stat(join(root, "src/components/Note.astro"));
    await stat(join(root, "components/Badge.astro"));
    return true;
  } catch {
    return false;
  }
}

async function writeFixtureSources(root: string): Promise<void> {
  await copyDir(FIXTURE_SRC, root);
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "astro-fixture",
      private: true,
      type: "module",
      dependencies: { astro: "7.4.5", "@asgrd/site": "file:./asgrd-site-0.2.0.tgz" },
    }),
  );
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    const st = await stat(src);
    if (st.isDirectory()) await copyDir(src, dest);
    else await writeFile(dest, await readFile(src));
  }
}

function diskFs(root: string) {
  const abs = (path: string) => join(root, path.replace(/^\/workspace/, "").replace(/^\//, "") || ".");
  return {
    async readFile(path: string) {
      return readFile(abs(path), "utf8");
    },
    async readFileBuffer(path: string) {
      return new Uint8Array(await readFile(abs(path)));
    },
    async writeFile(path: string, content: string | Uint8Array) {
      await mkdir(dirname(abs(path)), { recursive: true });
      await writeFile(abs(path), content);
    },
    async exists(path: string) {
      try {
        await stat(abs(path));
        return true;
      } catch {
        return false;
      }
    },
    async stat(path: string) {
      const st = await stat(abs(path));
      return { isFile: st.isFile(), isDirectory: st.isDirectory(), isSymbolicLink: false, mode: st.mode, size: st.size, mtime: st.mtime };
    },
    async lstat(path: string) {
      const { lstat } = await import("node:fs/promises");
      const st = await lstat(abs(path));
      return { isFile: st.isFile(), isDirectory: st.isDirectory(), isSymbolicLink: st.isSymbolicLink(), mode: st.mode, size: st.size, mtime: st.mtime };
    },
    async readdir(path: string) {
      return readdir(abs(path));
    },
    async mkdir(path: string, options?: { recursive?: boolean }) {
      await mkdir(abs(path), { recursive: options?.recursive === true });
    },
    async rm(path: string, options?: { recursive?: boolean; force?: boolean }) {
      await rm(abs(path), { recursive: options?.recursive === true, force: options?.force === true });
    },
    async mv(src: string, dest: string) {
      const { rename } = await import("node:fs/promises");
      await rename(abs(src), abs(dest));
    },
    resolvePath(base: string, path: string) {
      return path.startsWith("/") ? path : `${base.replace(/\/$/, "")}/${path}`;
    },
    async readlink(path: string) {
      const { readlink } = await import("node:fs/promises");
      return readlink(abs(path));
    },
  };
}

export async function readDist(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string) {
    for (const name of await readdir(dir)) {
      const full = join(dir, name);
      const st = await stat(full);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) await walk(full, rel);
      else out[rel] = (await readFile(full)).toString("base64");
    }
  }
  await walk(join(root, "dist"), "");
  return out;
}
