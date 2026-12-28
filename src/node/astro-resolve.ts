import { posix } from "./paths.js";

export interface ResolveReader {
  stat(path: string): Promise<{ kind: string; target?: string } | null>;
  read(path: string): Promise<Uint8Array | null>;
}

const CONDITIONS = ["workerd", "worker", "import", "module", "browser", "development", "default"];
const EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".astro", ".json", ".css", ".wasm"];

/** Node-style resolve with package `exports`, `imports`, self-references, and symlinks. */
export async function resolveAstroSpecifier(
  reader: ResolveReader,
  fromFile: string,
  spec: string,
  root: string,
): Promise<string | null> {
  if (!spec || spec.startsWith("node:") || isBareBuiltin(spec)) return spec.startsWith("node:") || isBareBuiltin(spec) ? spec : null;
  if (spec.startsWith("/") || spec.startsWith(".")) {
    const base = spec.startsWith("/") ? spec : posix.resolve(posix.dirname(fromFile), spec);
    return resolveFile(reader, posix.normalize(base));
  }
  if (spec.startsWith("#")) {
    const pkg = await nearestPackage(reader, posix.dirname(fromFile));
    if (!pkg) return null;
    return resolveImports(reader, pkg, spec);
  }
  const self = await selfReference(reader, fromFile, spec);
  if (self) return self;
  return resolvePackage(reader, posix.dirname(fromFile), spec, root);
}

async function selfReference(reader: ResolveReader, fromFile: string, spec: string): Promise<string | null> {
  const pkg = await nearestPackage(reader, posix.dirname(fromFile));
  if (!pkg) return null;
  const json = await readJson(reader, posix.join(pkg.dir, "package.json"));
  const name = typeof json?.name === "string" ? json.name : "";
  if (!name) return null;
  if (spec !== name && !spec.startsWith(`${name}/`)) return null;
  const rest = spec === name ? "." : `./${spec.slice(name.length + 1)}`;
  return resolveExports(reader, pkg.dir, json, rest);
}

async function resolvePackage(reader: ResolveReader, fromDir: string, spec: string, root: string): Promise<string | null> {
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
  const rest = spec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
  let current = fromDir;
  for (;;) {
    const dir = posix.join(current, "node_modules", name);
    const resolvedDir = await realDirectory(reader, dir);
    if (resolvedDir) {
      const json = await readJson(reader, posix.join(resolvedDir, "package.json"));
      const sub = rest ? `./${rest}` : ".";
      const exported = await resolveExports(reader, resolvedDir, json, sub);
      if (exported) return exported;
      const fallback = await resolveFile(reader, rest ? posix.join(resolvedDir, rest) : resolvedDir);
      if (fallback) return fallback;
    }
    if (current === root || current === "/") break;
    const parent = posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function resolveExports(
  reader: ResolveReader,
  pkgDir: string,
  json: Record<string, unknown> | null,
  subpath: string,
): Promise<string | null> {
  if (!json) return resolveFile(reader, subpath === "." ? pkgDir : posix.join(pkgDir, subpath.slice(2)));
  const exportsField = json.exports;
  if (exportsField == null) {
    if (subpath === ".") {
      const main = typeof json.module === "string" ? json.module : typeof json.main === "string" ? json.main : "index.js";
      return resolveFile(reader, posix.join(pkgDir, main));
    }
    return resolveFile(reader, posix.join(pkgDir, subpath.slice(2)));
  }
  const target = pickExport(exportsField, subpath);
  if (!target) return null;
  return resolveFile(reader, posix.join(pkgDir, target.replace(/^\.\//, "")));
}

function pickExport(exportsField: unknown, subpath: string): string | null {
  if (typeof exportsField === "string") return subpath === "." ? exportsField : null;
  if (!exportsField || typeof exportsField !== "object") return null;
  const map = exportsField as Record<string, unknown>;
  if (map[subpath] !== undefined) return pickCondition(map[subpath]);
  if (subpath === "." && (map.import || map.default || map.workerd || map.require)) return pickCondition(map);
  for (const [key, value] of Object.entries(map)) {
    if (!key.includes("*")) continue;
    const [prefix, suffix] = key.split("*");
    if (!subpath.startsWith(prefix ?? "") || (suffix && !subpath.endsWith(suffix))) continue;
    const star = subpath.slice((prefix ?? "").length, suffix ? subpath.length - suffix.length : undefined);
    const picked = pickCondition(value);
    if (picked) return picked.replaceAll("*", star);
  }
  return null;
}

function pickCondition(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickCondition(item);
      if (picked) return picked;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const map = value as Record<string, unknown>;
  for (const condition of CONDITIONS) {
    if (map[condition] !== undefined) {
      const picked = pickCondition(map[condition]);
      if (picked) return picked;
    }
  }
  return null;
}

async function resolveImports(reader: ResolveReader, pkg: { dir: string }, spec: string): Promise<string | null> {
  const json = await readJson(reader, posix.join(pkg.dir, "package.json"));
  const imports = json?.imports;
  if (!imports || typeof imports !== "object") return null;
  const target = pickExport(imports, spec);
  if (!target) return null;
  if (target.startsWith("./")) return resolveFile(reader, posix.join(pkg.dir, target.slice(2)));
  return resolveAstroSpecifier(reader, posix.join(pkg.dir, "package.json"), target, pkg.dir);
}

async function nearestPackage(reader: ResolveReader, start: string): Promise<{ dir: string } | null> {
  let current = start;
  for (;;) {
    const jsonPath = posix.join(current, "package.json");
    const stat = await reader.stat(jsonPath);
    if (stat && (stat.kind === "file" || stat.kind === "symlink")) return { dir: current };
    const parent = posix.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function realDirectory(reader: ResolveReader, dir: string): Promise<string | null> {
  const stat = await follow(reader, dir);
  if (!stat) return null;
  if (stat.kind === "dir") return stat.path;
  return null;
}

async function resolveFile(reader: ResolveReader, path: string): Promise<string | null> {
  const followed = await follow(reader, path);
  if (followed?.kind === "file") return followed.path;
  for (const ext of EXTENSIONS) {
    if (!ext) continue;
    const hit = await follow(reader, path + ext);
    if (hit?.kind === "file") return hit.path;
  }
  const dir = followed?.kind === "dir" ? followed.path : (await follow(reader, path))?.kind === "dir" ? path : null;
  if (dir || (await follow(reader, path))?.kind === "dir") {
    const base = dir ?? path;
    const json = await readJson(reader, posix.join(base, "package.json"));
    if (json) {
      const exported = await resolveExports(reader, base, json, ".");
      if (exported) return exported;
    }
    for (const name of ["index.js", "index.mjs", "index.ts", "index.astro"]) {
      const hit = await follow(reader, posix.join(base, name));
      if (hit?.kind === "file") return hit.path;
    }
  }
  return null;
}

async function follow(reader: ResolveReader, path: string): Promise<{ path: string; kind: string } | null> {
  let current = posix.normalize(path);
  for (let i = 0; i < 16; i += 1) {
    const stat = await reader.stat(current);
    if (!stat) return null;
    if (stat.kind !== "symlink") return { path: current, kind: stat.kind };
    const target = stat.target;
    if (!target) return null;
    current = target.startsWith("/") ? posix.normalize(target) : posix.normalize(posix.join(posix.dirname(current), target));
  }
  return null;
}

async function readJson(reader: ResolveReader, path: string): Promise<Record<string, unknown> | null> {
  const bytes = await reader.read(path);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isBareBuiltin(spec: string): boolean {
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
    "http",
    "https",
    "net",
    "tls",
    "child_process",
    "worker_threads",
    "wasi",
    "perf_hooks",
    "querystring",
    "string_decoder",
    "tty",
    "readline",
    "dns",
    "inspector",
    "vm",
  ].includes(spec);
}
