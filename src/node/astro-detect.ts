import { posix } from "./paths.js";

const UNSUPPORTED_COMMANDS = new Set(["dev", "preview", "check", "sync", "add", "docs", "telemetry", "preferences", "info"]);
const UNSUPPORTED_FLAGS = new Set([
  "--watch",
  "-w",
  "--outDir",
  "--verbose",
  "--silent",
  "--drafts",
  "--experimental-static-build",
]);

const SCRIPT_RE = /<script[\s>]/i;
const CLIENT_RE = /\bclient:(?:load|idle|visible|media|only)\b/;
const PREPROCESS_RE = /lang\s*=\s*["'](?:scss|sass|less|stylus|styl|pcss|postcss)["']/i;
const GET_STATIC_PATHS_RE = /\bgetStaticPaths\b/;

export interface DetectReader {
  stat(path: string): Promise<{ kind: string } | null>;
  read(path: string): Promise<Uint8Array | null>;
  readdir?(path: string): Promise<Array<{ name: string; kind: string }> | null>;
}

/** Why this `astro` invocation cannot stay on the worker, or null when it can. */
export function unsupportedAstroReason(args: readonly string[]): string | null {
  const cleaned = args.filter((arg) => arg !== "--");
  if (!cleaned.length) return "missing-command";
  const command = cleaned[0] ?? "";
  if (command !== "build") return UNSUPPORTED_COMMANDS.has(command) ? command : command;
  for (let i = 1; i < cleaned.length; i += 1) {
    const arg = cleaned[i] ?? "";
    if (arg === "--root" || arg.startsWith("--root=")) {
      if (arg === "--root") i += 1;
      continue;
    }
    if (UNSUPPORTED_FLAGS.has(arg) || arg.startsWith("--outDir=") || arg.startsWith("--watch")) return arg;
    if (arg.startsWith("-")) return arg;
  }
  return null;
}

export function astroRootArg(args: readonly string[], cwd: string): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--root") {
      const value = args[i + 1];
      if (!value) return cwd;
      return value.startsWith("/") ? posix.normalize(value) : posix.normalize(posix.join(cwd, value));
    }
    if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      return value.startsWith("/") ? posix.normalize(value) : posix.normalize(posix.join(cwd, value));
    }
  }
  return cwd;
}

/**
 * Features outside the static `@asgrd/site` subset. A non-null reason means
 * the command should run on the container with no partial `dist/` writes.
 */
export async function projectNeedsAstroFallback(reader: DetectReader, root: string): Promise<string | null> {
  const pkg = await readJson(reader, posix.join(root, "package.json"));
  if (!pkg) return "missing-package";
  const deps = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  if (!deps.astro) return "missing-astro";
  if (!deps["@asgrd/site"]) return "missing-asgrd-site";
  if (deps["@astrojs/cloudflare"] || deps["@astrojs/node"] || deps["@astrojs/vercel"] || deps["@astrojs/netlify"]) {
    return "adapter";
  }
  if (deps.tailwindcss || deps["@astrojs/tailwind"] || deps["@tailwindcss/vite"] || deps.postcss || deps.sass || deps.less) {
    return "css-pipeline";
  }
  if (deps["@astrojs/mdx"] || deps["@astrojs/react"] || deps["@astrojs/vue"] || deps["@astrojs/svelte"] || deps["@astrojs/preact"]) {
    return "unsupported-integration";
  }

  const config = await readAstroConfig(reader, root);
  if (!config) return "missing-config";
  if (/\boutput\s*:\s*['"](?:server|hybrid)['"]/.test(config)) return "non-static-output";
  if (/\badapter\s*:/.test(config)) return "adapter";
  if (/\bmarkdown\s*:/.test(config) && /mdx|remark|rehype/.test(config)) return "markdown";
  if (/integrations\s*:\s*\[([^\]]*)\]/s.test(config)) {
    const block = /integrations\s*:\s*\[([^\]]*)\]/s.exec(config)?.[1] ?? "";
    const names = [...block.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1] ?? "");
    for (const name of names) {
      if (name && name !== "asgardSite" && name !== "defineConfig") return `integration:${name}`;
    }
    if (!/asgardSite\s*\(/.test(block) && !/asgard-site|@asgrd\/site/.test(config)) return "missing-asgrd-integration";
  } else if (!/@asgrd\/site/.test(config)) {
    return "missing-asgrd-integration";
  }
  if (/image\s*:\s*\{[^}]*service/.test(config) && !/passthroughImageService|noop/.test(config)) return "image-service";
  if (/vite\s*:\s*\{[^}]*css/.test(config) || /postcss/.test(config)) return "css-pipeline";

  if (await exists(reader, posix.join(root, "tailwind.config.js"))) return "tailwind";
  if (await exists(reader, posix.join(root, "tailwind.config.mjs"))) return "tailwind";
  if (await exists(reader, posix.join(root, "postcss.config.js"))) return "postcss";
  if (await exists(reader, posix.join(root, "postcss.config.mjs"))) return "postcss";
  if (await exists(reader, posix.join(root, "postcss.config.cjs"))) return "postcss";

  const pages = await walkFiles(reader, posix.join(root, "src/pages"));
  if (!pages.some((file) => file.endsWith(".astro"))) return "no-astro-pages";
  for (const file of pages) {
    if (file.endsWith(".md") || file.endsWith(".mdx") || file.endsWith(".markdown")) return "markdown-page";
    if (file.includes("[") && file.includes("]")) return "dynamic-route";
    if (!file.endsWith(".astro") && !file.endsWith(".ts") && !file.endsWith(".js")) continue;
    if (file.endsWith(".astro") || file.endsWith(".ts") || file.endsWith(".js")) {
      const text = await readText(reader, file);
      if (!text) continue;
      if (file.endsWith(".astro")) {
        if (SCRIPT_RE.test(text)) return "client-script";
        if (CLIENT_RE.test(text)) return "client-island";
        if (PREPROCESS_RE.test(text)) return "css-preprocessor";
        if (GET_STATIC_PATHS_RE.test(text)) return "getStaticPaths";
      }
    }
  }

  const srcFiles = await walkFiles(reader, posix.join(root, "src"));
  for (const file of srcFiles) {
    if (file.endsWith(".astro")) {
      const text = await readText(reader, file);
      if (!text) continue;
      if (SCRIPT_RE.test(text)) return "client-script";
      if (CLIENT_RE.test(text)) return "client-island";
      if (PREPROCESS_RE.test(text)) return "css-preprocessor";
    }
    if (/\.(scss|sass|less|styl)$/.test(file)) return "css-preprocessor";
  }

  const wasm = await missingWasm(reader, root);
  if (wasm) return wasm;
  const site = await readText(reader, posix.join(root, "node_modules/@asgrd/site/dist/astro/files.js"));
  if (site && /from ["']node:fs["']/.test(site) && !/fs\/promises/.test(site)) return "sync-asgrd-site";
  return null;
}

async function missingWasm(reader: DetectReader, root: string): Promise<string | null> {
  const compiler = await findFirst(reader, root, [
    "node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
    "node_modules/@astrojs/compiler-rs/node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
  ]);
  if (!compiler) return "missing-compiler-wasm";
  const rolldown = await findFirst(reader, root, [
    "node_modules/@rolldown/workerd/dist/rolldown-binding.wasm32-emscripten.wasm",
    "node_modules/@rolldown/workerd/dist/workerd/rolldown.wasm",
  ]);
  if (!rolldown) return "missing-rolldown-wasm";
  const css = await findFirst(reader, root, ["node_modules/lightningcss-wasm/lightningcss_node.wasm"]);
  if (!css) return "missing-lightningcss-wasm";
  return null;
}

export async function findWasmPaths(
  reader: DetectReader,
  root: string,
): Promise<{ compiler: string; rolldown: string; lightningcss: string } | null> {
  const compiler = await findFirst(reader, root, [
    "node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
    "node_modules/@astrojs/compiler-rs/node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
  ]);
  const rolldown = await findFirst(reader, root, [
    "node_modules/@rolldown/workerd/dist/rolldown-binding.wasm32-emscripten.wasm",
  ]);
  const lightningcss = await findFirst(reader, root, ["node_modules/lightningcss-wasm/lightningcss_node.wasm"]);
  if (!compiler || !rolldown || !lightningcss) return null;
  return { compiler, rolldown, lightningcss };
}

async function findFirst(reader: DetectReader, root: string, rels: string[]): Promise<string | null> {
  for (const rel of rels) {
    const path = posix.join(root, rel);
    if (await exists(reader, path)) return path;
  }
  return null;
}

async function readAstroConfig(reader: DetectReader, root: string): Promise<string | null> {
  for (const name of ["astro.config.mjs", "astro.config.js", "astro.config.ts", "astro.config.mts"]) {
    const text = await readText(reader, posix.join(root, name));
    if (text) return text;
  }
  return null;
}

async function walkFiles(reader: DetectReader, dir: string): Promise<string[]> {
  const out: string[] = [];
  await walk(reader, dir, out);
  return out;
}

async function walk(reader: DetectReader, dir: string, out: string[]): Promise<void> {
  const listed = reader.readdir ? await reader.readdir(dir) : null;
  if (!listed) return;
  for (const entry of listed) {
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") await walk(reader, child, out);
    else out.push(child);
  }
}

async function exists(reader: DetectReader, path: string): Promise<boolean> {
  const stat = await reader.stat(path);
  return Boolean(stat);
}

async function readText(reader: DetectReader, path: string): Promise<string | null> {
  const bytes = await reader.read(path);
  if (!bytes) return null;
  return new TextDecoder().decode(bytes);
}

async function readJson(reader: DetectReader, path: string): Promise<Record<string, unknown> | null> {
  const text = await readText(reader, path);
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}
