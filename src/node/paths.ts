import path from "node:path";

/** Workspace paths are POSIX even when this file is bundled for a worker. */
export const posix = path.posix;

export function normalizeAbs(input: string): string {
  const normalized = posix.normalize(input.startsWith("/") ? input : `/${input}`);
  if (normalized.length > 1 && normalized.endsWith("/")) return normalized.slice(0, -1);
  return normalized;
}

export function joinAbs(base: string, rel: string): string {
  if (!rel || rel === ".") return normalizeAbs(base);
  if (rel.startsWith("/")) return normalizeAbs(rel);
  return normalizeAbs(posix.join(base, rel));
}

export function relativeTo(root: string, absolute: string): string | null {
  const base = normalizeAbs(root);
  const full = normalizeAbs(absolute);
  if (full === base) return "";
  const prefix = base === "/" ? "/" : `${base}/`;
  if (!full.startsWith(prefix)) return null;
  return full.slice(prefix.length);
}

export function quoteSh(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function isShellIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}
