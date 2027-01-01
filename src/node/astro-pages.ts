import { posix } from "./paths.js";

export interface PageRoute {
  /** Absolute path of the `.astro` file. */
  file: string;
  /** URL pathname, always starting with `/`. */
  route: string;
  /** Path under `dist/`, using Astro's default directory format. */
  outfile: string;
}

export interface PageReader {
  readdir(path: string): Promise<Array<{ name: string; kind: string }> | null>;
}

/** Discover static `.astro` pages under `src/pages`. Dynamic `[param]` files and `_` private paths are omitted. */
export async function discoverPages(reader: PageReader, root: string): Promise<PageRoute[]> {
  const pagesDir = posix.join(root, "src/pages");
  const files: string[] = [];
  await walk(reader, pagesDir, files);
  const routes: PageRoute[] = [];
  for (const file of files) {
    if (!file.endsWith(".astro")) continue;
    const rel = file.slice(pagesDir.length + 1);
    if (isPrivatePagePath(rel)) continue;
    if (rel.includes("[") || rel.includes("]")) continue;
    routes.push(pageRoute(file, rel));
  }
  routes.sort((a, b) => (a.route < b.route ? -1 : 1));
  return routes;
}

/** Astro ignores any `src/pages` segment that starts with `_`. */
export function isPrivatePagePath(rel: string): boolean {
  return rel.split("/").some((part) => part.startsWith("_"));
}

export function pageRoute(file: string, rel: string): PageRoute {
  const withoutExt = rel.replace(/\.astro$/, "");
  if (withoutExt === "404" || withoutExt === "500") {
    return { file, route: `/${withoutExt}`, outfile: `${withoutExt}.html` };
  }
  const parts = withoutExt.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "index";
  const dirs = last === "index" ? parts.slice(0, -1) : parts;
  const route = dirs.length ? `/${dirs.join("/")}` : "/";
  const outfile = route === "/" ? "index.html" : `${dirs.join("/")}/index.html`;
  return { file, route, outfile };
}

/** Copy every file under `public/` to the matching `dist/` path. */
export async function listPublicFiles(reader: PageReader, root: string): Promise<Array<{ from: string; to: string }>> {
  const publicDir = posix.join(root, "public");
  const files: string[] = [];
  await walk(reader, publicDir, files);
  return files.map((from) => ({
    from,
    to: from.slice(publicDir.length + 1),
  }));
}

async function walk(reader: PageReader, dir: string, out: string[]): Promise<void> {
  const listed = await reader.readdir(dir);
  if (!listed) return;
  for (const entry of listed) {
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") await walk(reader, child, out);
    else out.push(child);
  }
}

/** Astro `normalizedFilename`: path from the project root, starting with `/`. */
export function normalizedFilename(root: string, filename: string): string {
  const normalizedRoot = root.endsWith("/") ? root : `${root}/`;
  if (filename.startsWith(normalizedRoot)) return filename.slice(normalizedRoot.length - 1);
  if (filename.startsWith(root)) return filename.slice(root.length) || "/";
  return filename;
}
