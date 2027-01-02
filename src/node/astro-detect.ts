import { isPrivatePagePath } from "./astro-pages.js";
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
const CSS_IMPORT_RE = /(?:import|export)\s+(?:[^'"\n]+from\s+)?["'][^"']+\.css["']/;
const ALLOWED_CONFIG_KEYS = new Set(["integrations"]);

export interface DetectReader {
  stat(path: string): Promise<{ kind: string } | null>;
  read(path: string): Promise<Uint8Array | null>;
  readdir?(path: string): Promise<Array<{ name: string; kind: string }> | null>;
}

/** Why this `astro` invocation cannot stay on the worker, or null when it can. */
export function unsupportedAstroReason(args: readonly string[]): string | null {
  const cleaned = args.filter((arg) => arg !== "--");
  if (!cleaned.length) return "missing astro subcommand";
  const command = cleaned[0] ?? "";
  if (command !== "build") return `unsupported command "${command}"`;
  for (let i = 1; i < cleaned.length; i += 1) {
    const arg = cleaned[i] ?? "";
    if (arg === "--root" || arg.startsWith("--root=")) {
      if (arg === "--root") i += 1;
      continue;
    }
    if (UNSUPPORTED_FLAGS.has(arg) || arg.startsWith("--outDir=") || arg.startsWith("--watch")) return `unsupported flag "${arg}"`;
    if (arg.startsWith("-")) return `unsupported flag "${arg}"`;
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
  if (!pkg) return "package.json is missing";
  const deps = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  if (!deps.astro) return "package.json does not depend on astro";
  if (!deps["@asgrd/site"]) return "package.json does not depend on @asgrd/site";
  const adapter = ["@astrojs/cloudflare", "@astrojs/node", "@astrojs/vercel", "@astrojs/netlify"].find((name) => deps[name]);
  if (adapter) return `adapter dependency ${adapter}`;
  const cssDep = ["tailwindcss", "@astrojs/tailwind", "@tailwindcss/vite", "postcss", "sass", "less"].find((name) => deps[name]);
  if (cssDep) return `CSS pipeline dependency ${cssDep}`;
  const integration = ["@astrojs/mdx", "@astrojs/react", "@astrojs/vue", "@astrojs/svelte", "@astrojs/preact"].find((name) => deps[name]);
  if (integration) return `unsupported integration ${integration}`;

  const configFile = await readAstroConfigFile(reader, root);
  if (!configFile) return "astro config is missing";
  const configFallback = unsupportedAstroConfig(configFile.text, configFile.name);
  if (configFallback) return configFallback;

  for (const name of ["tailwind.config.js", "tailwind.config.mjs", "postcss.config.js", "postcss.config.mjs", "postcss.config.cjs"]) {
    if (await exists(reader, posix.join(root, name))) return `${name} is present`;
  }

  const pagesDir = posix.join(root, "src/pages");
  const pages = await walkFiles(reader, pagesDir);
  if (!pages.some((file) => file.endsWith(".astro") && !isPrivatePagePath(file.slice(pagesDir.length + 1)))) {
    return "no static .astro pages under src/pages";
  }
  for (const file of pages) {
    const rel = file.slice(pagesDir.length + 1);
    if (isPrivatePagePath(rel)) continue;
    if (file.endsWith(".md") || file.endsWith(".mdx") || file.endsWith(".markdown")) return `Markdown page src/pages/${rel}`;
    if (file.includes("[") && file.includes("]")) return `dynamic route src/pages/${rel}`;
    if (!file.endsWith(".astro")) return `non-Astro page src/pages/${rel}`;
    const text = await readText(reader, file);
    if (!text) continue;
    if (SCRIPT_RE.test(text)) return `client script in src/pages/${rel}`;
    if (CLIENT_RE.test(text)) return `client island in src/pages/${rel}`;
    if (PREPROCESS_RE.test(text)) return `CSS preprocessor in src/pages/${rel}`;
    if (GET_STATIC_PATHS_RE.test(text)) return `getStaticPaths in src/pages/${rel}`;
    if (CSS_IMPORT_RE.test(text)) return `CSS import in src/pages/${rel}`;
  }

  const srcFiles = await walkFiles(reader, posix.join(root, "src"));
  for (const file of srcFiles) {
    if (file.startsWith(`${pagesDir}/`) && isPrivatePagePath(file.slice(pagesDir.length + 1))) continue;
    if (file.endsWith(".astro") || file.endsWith(".ts") || file.endsWith(".js") || file.endsWith(".mjs")) {
      const text = await readText(reader, file);
      if (!text) continue;
      const rel = file.slice(posix.join(root, "src").length + 1);
      if (file.endsWith(".astro")) {
        if (SCRIPT_RE.test(text)) return `client script in src/${rel}`;
        if (CLIENT_RE.test(text)) return `client island in src/${rel}`;
        if (PREPROCESS_RE.test(text)) return `CSS preprocessor in src/${rel}`;
      }
      if (CSS_IMPORT_RE.test(text)) return `CSS import in src/${rel}`;
    }
    if (/\.(scss|sass|less|styl)$/.test(file)) return `CSS preprocessor file ${file.slice(root.length + 1)}`;
  }

  const wasm = await missingWasm(reader, root);
  if (wasm) return wasm;
  const site = await readText(reader, posix.join(root, "node_modules/@asgrd/site/dist/astro/files.js"));
  if (site && /from ["']node:fs["']/.test(site) && !/fs\/promises/.test(site)) return "@asgrd/site still imports node:fs";
  return null;
}

async function missingWasm(reader: DetectReader, root: string): Promise<string | null> {
  const compiler = await findFirst(reader, root, [
    "node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
    "node_modules/@astrojs/compiler-rs/node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm",
  ]);
  if (!compiler) return "missing @astrojs/compiler-binding-wasm32-wasi";
  const rolldown = await findFirst(reader, root, [
    "node_modules/@rolldown/workerd/dist/rolldown-binding.wasm32-emscripten.wasm",
    "node_modules/@rolldown/workerd/dist/workerd/rolldown.wasm",
  ]);
  if (!rolldown) return "missing @rolldown/workerd WASM";
  const css = await findFirst(reader, root, ["node_modules/lightningcss-wasm/lightningcss_node.wasm"]);
  if (!css) return "missing lightningcss-wasm";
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

/** Fall back when the config sets anything besides `integrations: [asgardSite()]`. */
export function unsupportedAstroConfig(config: string, file = "astro config"): string | null {
  if (/\boutput\s*:\s*['"](?:server|hybrid)['"]/.test(config)) return `non-static output in ${file}`;
  if (/\badapter\s*:/.test(config)) return `adapter in ${file}`;
  const object = configObjectLiteral(config);
  if (!object) return `unreadable ${file}`;
  const keys = topLevelKeys(object);
  if (!keys) return `spread, shorthand, or computed key in ${file}`;
  for (const key of keys) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) return `config key "${key}" in ${file}`;
  }
  const integrations = topLevelValue(object, "integrations");
  if (!integrations || !integrations.startsWith("[")) return `unreadable integrations list in ${file}`;
  const inner = matchingSlice(integrations, 0, "[", "]");
  if (inner == null) return `unreadable integrations list in ${file}`;
  const names = [...inner.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1] ?? "");
  if (!names.length) return `missing asgardSite integration in ${file}`;
  for (const name of names) {
    if (name !== "asgardSite") return `integration "${name}" in ${file}`;
  }
  return null;
}

function configObjectLiteral(config: string): string | null {
  const define = /defineConfig\s*\(/.exec(config);
  if (define) {
    const start = config.indexOf("{", define.index);
    if (start < 0) return null;
    return matchingSlice(config, start, "{", "}");
  }
  const exported = /export\s+default\s*\{/.exec(config);
  if (!exported) return null;
  const start = config.indexOf("{", exported.index);
  return matchingSlice(config, start, "{", "}");
}

function matchingSlice(source: string, start: number, open: string, close: string): string | null {
  if (source[start] !== open) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function topLevelKeys(objectLiteral: string): string[] | null {
  const keys: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let expectKey = false;
  for (let i = 0; i < objectLiteral.length; i += 1) {
    const ch = objectLiteral[i] ?? "";
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") {
      depth += 1;
      if (depth === 1 && ch === "{") expectKey = true;
      continue;
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      depth -= 1;
      continue;
    }
    if (depth === 1 && ch === ",") {
      expectKey = true;
      continue;
    }
    if (depth === 1 && expectKey && (ch === "." || ch === "[")) return null;
    if (depth === 1 && expectKey && (ch === "'" || ch === '"' || ch === "`")) {
      const parsed = readQuotedKey(objectLiteral, i);
      if (!parsed) return null;
      keys.push(parsed.key);
      i = parsed.end;
      expectKey = false;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (depth === 1 && expectKey && /[A-Za-z_$]/.test(ch)) {
      const rest = objectLiteral.slice(i);
      const match = /^([A-Za-z_$][\w$]*)\s*:/.exec(rest);
      if (!match) return null;
      keys.push(match[1] ?? "");
      i += match[0].length - 1;
      expectKey = false;
    }
  }
  return keys;
}

function readQuotedKey(source: string, start: number): { key: string; end: number } | null {
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let key = "";
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      const next = source[i + 1];
      if (next == null) return null;
      key += next;
      i += 1;
      continue;
    }
    if (ch === quote) {
      let cursor = i + 1;
      while (cursor < source.length && /\s/.test(source[cursor] ?? "")) cursor += 1;
      if (source[cursor] !== ":") return null;
      return { key, end: cursor };
    }
    key += ch;
  }
  return null;
}

function topLevelValue(objectLiteral: string, key: string): string | null {
  const re = new RegExp(`(?:^|[,{])\\s*(?:${key}|["'\`]${key}["'\`])\\s*:`);
  const match = re.exec(objectLiteral);
  if (!match) return null;
  return objectLiteral.slice(match.index + match[0].length).trim();
}

async function readAstroConfigFile(reader: DetectReader, root: string): Promise<{ name: string; text: string } | null> {
  for (const name of ["astro.config.mjs", "astro.config.js", "astro.config.ts", "astro.config.mts"]) {
    const text = await readText(reader, posix.join(root, name));
    if (text) return { name, text };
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
