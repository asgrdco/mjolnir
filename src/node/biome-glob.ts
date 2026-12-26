/** Default globs for files Biome formats and lints on the worker. */
export const DEFAULT_BIOME_GLOBS: readonly string[] = [
  "**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,json,jsonc,css,html}",
];

const SKIP_DIRS = new Set([".git", ".hg", ".svn", ".mjolnir", "node_modules"]);

export function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(name);
}

/** Match a workspace-relative POSIX path against one glob. */
export function matchGlob(path: string, glob: string): boolean {
  const normalized = path.replace(/^\/+/, "");
  return globToRegExp(glob).test(normalized);
}

export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchGlob(path, glob));
}

export function globToRegExp(glob: string): RegExp {
  const expanded = expandBraces(glob.replace(/\\/g, "/"));
  const parts = expanded.map((pattern) => globPatternToRegExp(pattern));
  if (parts.length === 1) return parts[0]!;
  return new RegExp(`^(?:${parts.map((part) => part.source.slice(1, -1)).join("|")})$`);
}

function expandBraces(glob: string): string[] {
  const start = glob.indexOf("{");
  if (start < 0) return [glob];
  const end = glob.indexOf("}", start + 1);
  if (end < 0) return [glob];
  const prefix = glob.slice(0, start);
  const suffix = glob.slice(end + 1);
  const options = glob.slice(start + 1, end).split(",");
  const out: string[] = [];
  for (const option of options) {
    out.push(...expandBraces(`${prefix}${option}${suffix}`));
  }
  return out;
}

function globPatternToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] ?? "";
    if (ch === "*" && glob[i + 1] === "*") {
      const next = glob[i + 2];
      if (next === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if ("+.^$()|[]\\".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  out += "$";
  return new RegExp(out);
}
