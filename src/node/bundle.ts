import { moduleNotFound } from "./errors.js";
import { WORKER_MODULE_BUDGET } from "./limits.js";
import { posix } from "./paths.js";
import { wrapJsonModule, wrapUserModule } from "./rewrite.js";

export interface FileReader {
  stat(path: string): Promise<{ kind: "file" | "dir" | "symlink"; target?: string } | null>;
  read(path: string): Promise<Uint8Array | null>;
}

const BUILTINS = new Set([
  "fs", "fs/promises", "path", "path/posix", "os", "child_process", "process", "buffer", "crypto",
  "tls", "stream", "events", "util", "url", "querystring", "assert", "zlib", "string_decoder",
  "module", "http", "https", "net", "dns", "cluster", "worker_threads", "vm", "tty", "readline",
  "constants", "console",
]);

export function isBuiltin(spec: string): boolean {
  const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
  return BUILTINS.has(bare) || BUILTINS.has(spec);
}

const SPEC_RE = [
  /require\(\s*(['"])([^'"]+)\1\s*\)/g,
  /import\s+(?:[^'";]*?\s+from\s+)?(['"])([^'"]+)\1/g,
  /import\(\s*(['"])([^'"]+)\1\s*\)/g,
  /export\s+(?:[^'";]*?\s+from\s+)(['"])([^'"]+)\1/g,
];

const SYNC_FS = new Set(["fs", "node:fs"]);

/** A specifier the Dynamic Worker cannot serve. The caller runs the command on the container. */
export class GraphFallback extends Error {
  constructor(
    readonly reason: "sync-fs" | "dynamic-specifier",
    detail: string,
  ) {
    super(detail);
    this.name = "GraphFallback";
  }
}

/**
 * `require(expr)` or `import(expr)` whose argument is not a string literal.
 * String literals are stripped first so `require("fs/promises")` stays a
 * static edge. A leftover call is treated as unresolvable.
 */
export function hasDynamicSpecifier(source: string): boolean {
  const stripped = source.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, "''");
  return /\brequire\s*\(\s*(?!['"])/.test(stripped) || /\bimport\s*\(\s*(?!['"])/.test(stripped);
}

export function usesSyncFs(source: string): string | null {
  for (const spec of staticSpecs(source)) {
    if (SYNC_FS.has(spec)) return spec;
  }
  return null;
}

export function staticSpecs(source: string): string[] {
  const specs = new Set<string>();
  for (const pattern of SPEC_RE) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const spec = match[2];
      if (spec) specs.add(spec);
    }
  }
  return [...specs];
}

async function isFile(reader: FileReader, path: string): Promise<boolean> {
  const stat = await reader.stat(path);
  return stat?.kind === "file" || stat?.kind === "symlink";
}

async function resolveFile(reader: FileReader, path: string): Promise<string | null> {
  if (await isFile(reader, path)) return path;
  for (const ext of [".js", ".json", ".cjs", ".mjs"]) {
    if (await isFile(reader, path + ext)) return path + ext;
  }
  const pkgText = await readText(reader, `${path}/package.json`);
  if (pkgText) {
    const main = mainOf(pkgText);
    if (main) return resolveFile(reader, posix.join(path, main));
  }
  for (const ext of ["/index.js", "/index.json", "/index.cjs", "/index.mjs"]) {
    if (await isFile(reader, path + ext)) return path + ext;
  }
  return null;
}

function mainOf(packageJson: string): string | null {
  try {
    const doc = JSON.parse(packageJson) as {
      main?: string;
      exports?: string | { ["."]?: string | { require?: string; import?: string; default?: string } };
    };
    if (typeof doc.exports === "string") return doc.exports;
    const dot = doc.exports?.["."];
    if (typeof dot === "string") return dot;
    if (dot && typeof dot === "object") return dot.require || dot.import || dot.default || null;
    return doc.main || null;
  } catch {
    return null;
  }
}

async function readText(reader: FileReader, path: string): Promise<string | null> {
  const bytes = await reader.read(path);
  if (!bytes) return null;
  return new TextDecoder().decode(bytes);
}

async function resolvePackage(reader: FileReader, fromDir: string, spec: string): Promise<string | null> {
  let current = fromDir;
  const sub = spec.split("/");
  const name = spec.startsWith("@") ? sub.slice(0, 2).join("/") : sub[0] ?? spec;
  const rest = spec.startsWith("@") ? sub.slice(2).join("/") : sub.slice(1).join("/");
  for (;;) {
    const base = posix.join(current, "node_modules", name);
    const hit = await resolveFile(reader, rest ? posix.join(base, rest) : base);
    if (hit) return hit;
    const parent = posix.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export async function resolveSpecifier(reader: FileReader, fromFile: string, spec: string): Promise<string | null> {
  if (isBuiltin(spec)) return null;
  if (spec.startsWith("/") || spec.startsWith(".")) {
    const base = spec.startsWith("/") ? spec : posix.resolve(posix.dirname(fromFile), spec);
    return resolveFile(reader, posix.normalize(base));
  }
  return resolvePackage(reader, posix.dirname(fromFile), spec);
}

export interface BundledModule {
  id: string;
  filename: string;
  source: string;
}

export interface BundleGraph {
  entryId: string;
  modules: BundledModule[];
  /** `${from}\0${spec}` → absolute module id. */
  resolutions: Record<string, string>;
  bytes: number;
}

/**
 * Follow literal `require` / `import` edges and wrap each file as a worker module.
 * Stops with a clear error at the Dynamic Worker size limit instead of handing
 * workerd a graph it will reject.
 */
export async function bundleGraph(
  reader: FileReader,
  entry: { filename: string; source: string },
  budget = WORKER_MODULE_BUDGET,
): Promise<BundleGraph> {
  const modules: BundledModule[] = [];
  const resolutions: Record<string, string> = {};
  const seen = new Set<string>();
  let bytes = 0;

  async function add(filename: string, source: string, asyncMain: boolean): Promise<void> {
    if (seen.has(filename)) return;
    seen.add(filename);
    const syncFs = usesSyncFs(source);
    if (syncFs) {
      throw new GraphFallback("sync-fs", `${filename} imports ${syncFs}; the worker only implements fs/promises`);
    }
    if (hasDynamicSpecifier(source)) {
      throw new GraphFallback("dynamic-specifier", `${filename} uses a require() or import() that is not a string literal`);
    }
    const wrapped = filename.endsWith(".json") ? wrapJsonModule(source) : wrapUserModule(source, asyncMain);
    bytes += wrapped.length;
    if (bytes > budget) {
      throw new Error(
        `script graph is ${bytes} bytes, over the Dynamic Worker module limit (${budget} bytes, workerd's ceiling is 64 MiB). Largest file: ${filename}`,
      );
    }
    modules.push({ id: filename, filename, source: wrapped });
    for (const spec of staticSpecs(source)) {
      if (isBuiltin(spec)) continue;
      const resolved = await resolveSpecifier(reader, filename, spec);
      if (!resolved) throw moduleNotFound(spec);
      resolutions[`${filename}\0${spec}`] = resolved;
      const next = await readText(reader, resolved);
      if (next === null) throw moduleNotFound(spec);
      await add(resolved, next, false);
    }
  }

  await add(entry.filename, entry.source, true);
  return { entryId: entry.filename, modules, resolutions, bytes };
}
