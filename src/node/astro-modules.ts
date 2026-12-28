import { resolveAstroSpecifier, type ResolveReader } from "./astro-resolve.js";
import { posix } from "./paths.js";

export interface WorkerModuleMap {
  modules: Record<string, { js: string } | { wasm: ArrayBuffer }>;
  mainModule: string;
}

interface ImportHit {
  spec: string;
  start: number;
}

const IMPORT_RE =
  /(?:import|export)(?:[^'"\n]*?\s+from\s+|\s+)(['"])([^'"]+)\1|import\s*\(\s*(['"])([^'"]+)\3\s*\)|(?:import|export)\s*\{[^}]*\}\s*from\s*(['"])([^'"]+)\5/g;

/** Literal ESM specifiers, including multiline `import { ... } from` blocks. */
export function findStaticImports(source: string): ImportHit[] {
  const hits: ImportHit[] = [];
  const seen = new Set<string>();
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[2] ?? match[4] ?? match[6];
    if (!spec) continue;
    const start = (match.index ?? 0) + match[0].lastIndexOf(spec);
    const key = `${start}:${spec}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ spec, start });
  }
  return hits;
}

/**
 * Collect an ESM graph from the workspace and rewrite specifiers so the
 * Worker Loader can host it. Wasm files become `{ wasm }` modules keyed by
 * the original specifier when the caller asks, otherwise by a `.wasm` name.
 */
export async function collectWorkerModules(
  reader: ResolveReader,
  options: {
    root: string;
    entryName: string;
    entrySource: string;
    wasm?: Record<string, ArrayBuffer>;
    extra?: Record<string, string>;
  },
): Promise<WorkerModuleMap> {
  const modules: WorkerModuleMap["modules"] = {};
  const names = new Map<string, string>();
  const wasm = options.wasm ?? {};

  const nameFor = (id: string): string => {
    const existing = names.get(id);
    if (existing) return existing;
    const next = id === options.entryName ? options.entryName : `m${names.size}.js`;
    names.set(id, next);
    return next;
  };

  async function add(id: string, source: string): Promise<void> {
    const moduleName = nameFor(id);
    if (modules[moduleName]) return;
    modules[moduleName] = { js: "" };
    const rewritten = await rewrite(id, source);
    modules[moduleName] = { js: rewritten };
    if (names.size > 4000) throw new Error(`astro worker graph exceeded 4000 modules at ${id}`);
  }

  async function rewrite(fromId: string, source: string): Promise<string> {
    const replacements: Array<{ start: number; end: number; text: string }> = [];
    for (const match of findStaticImports(source)) {
      const spec = match.spec;
      const specStart = match.start;
      if (specStart < 0) continue;
      const quote = '"';
      const wasmBytes = wasm[spec] ?? wasm[spec.replace(/^\.\//, "")] ?? (spec.endsWith(".wasm") ? wasm[spec] : undefined);
      if (wasmBytes || spec.endsWith(".wasm")) {
        const bytes = wasmBytes ?? wasm["./" + spec.replace(/^\.\//, "")];
        if (bytes) {
          // Keep the original specifier so Worker Loader can satisfy
          // `@rolldown/workerd/rolldown.wasm` under that exact name.
          modules[spec] = { wasm: bytes.slice(0) };
          continue;
        }
      }
      if (spec === "fs/promises" || spec === "node:fs/promises") {
        replacements.push({ start: specStart, end: specStart + spec.length, text: "./fs-promises.js" });
        continue;
      }
      if (spec.startsWith("node:") || isBuiltin(spec)) continue;
      const resolved = await resolveAstroSpecifier(reader, fromId.startsWith("/") ? fromId : posix.join(options.root, fromId), spec, options.root);
      if (!resolved) continue;
      if (resolved.endsWith(".wasm") && wasm[resolved]) {
        const wasmName = `w${Object.keys(modules).length}.wasm`;
        modules[wasmName] = { wasm: wasm[resolved]!.slice(0) };
        replacements.push({ start: specStart, end: specStart + spec.length, text: `./${wasmName}` });
        continue;
      }
      if (!/\.(?:[cm]?js|ts|mts|cts|json|astro)$/.test(resolved) && !resolved.endsWith(".js")) continue;
      const bytes = await reader.read(resolved);
      if (!bytes) continue;
      if (bytes[0] === 0) continue;
      const text = new TextDecoder().decode(bytes);
      const childName = nameFor(resolved);
      if (!modules[childName]) {
        if (resolved.endsWith(".json")) {
          modules[childName] = { js: `export default ${text};\n` };
        } else {
          await add(resolved, text);
        }
      }
      const rel = relativeModule(moduleNameSafe(fromId, options.entryName, names), childName);
      replacements.push({ start: specStart, end: specStart + spec.length, text: rel });
      void quote;
    }
    let out = source;
    for (const item of replacements.sort((a, b) => b.start - a.start)) {
      out = out.slice(0, item.start) + item.text + out.slice(item.end);
    }
    return out;
  }

  if (options.extra) {
    for (const [name, source] of Object.entries(options.extra)) modules[name] = { js: source };
  }
  await add(options.entryName, options.entrySource);
  return { modules, mainModule: options.entryName };
}

function moduleNameSafe(id: string, entry: string, names: Map<string, string>): string {
  return names.get(id) ?? entry;
}

function relativeModule(from: string, to: string): string {
  if (from === to) return `./${to}`;
  return `./${to}`;
}

function isBuiltin(spec: string): boolean {
  const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
  return [
    "fs",
    "fs/promises",
    "path",
    "os",
    "url",
    "crypto",
    "buffer",
    "util",
    "stream",
    "events",
    "module",
    "async_hooks",
    "assert",
    "zlib",
    "wasi",
    "worker_threads",
  ].includes(bare);
}
