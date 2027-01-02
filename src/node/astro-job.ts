import { Buffer } from "node:buffer";

import { findWasmPaths, projectNeedsAstroFallback, type DetectReader } from "./astro-detect.js";
import { hashTransform, imageFormat, imageSize, propsToFilename } from "./astro-hash.js";
import { collectWorkerModules, findStaticImports } from "./astro-modules.js";
import { discoverPages, listPublicFiles, normalizedFilename } from "./astro-pages.js";
import { resolveAstroSpecifier } from "./astro-resolve.js";
import {
  astroAssetsModuleSource,
  compilerWorkerSource,
  contentWorkerSource,
  cssWorkerSource,
  renderWorkerSource,
  rolldownWorkerSource,
} from "./astro-workers.js";
import { FS_MESSAGE_BYTES } from "./limits.js";
import { posix } from "./paths.js";
import type { FsBridge } from "./promise-fs.js";
import { readBridgeFile } from "./tsc-preload.js";

export interface AstroJobInput {
  root: string;
  args: string[];
}

export interface AstroJobResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  fallback?: string;
}

export interface AstroWorkerLaunch {
  (request: {
    id: string;
    mainModule: string;
    modules: Record<string, { js?: string; wasm?: ArrayBuffer }>;
    body: unknown;
    compatibilityDate?: string;
  }): Promise<unknown>;
}

export async function runAstroJob(
  bridge: FsBridge,
  input: AstroJobInput,
  launch: AstroWorkerLaunch,
): Promise<AstroJobResult> {
  const reader = bridgeReader(bridge);
  const fallback = await projectNeedsAstroFallback(reader, input.root);
  if (fallback) return { stdout: "", stderr: "", exitCode: 0, fallback };

  const wasmPaths = await findWasmPaths(reader, input.root);
  if (!wasmPaths) return { stdout: "", stderr: "", exitCode: 0, fallback: "required WASM packages are missing" };

  const pages = await discoverPages(reader, input.root);
  if (!pages.length) return { stdout: "", stderr: "", exitCode: 0, fallback: "no static .astro pages under src/pages" };

  const compilerWasm = await readRequired(bridge, wasmPaths.compiler);
  const rolldownWasm = await readRequired(bridge, wasmPaths.rolldown);
  const cssWasm = await readRequired(bridge, wasmPaths.lightningcss);

  const content = (await launch({
    id: "content",
    ...(await contentModules(reader, input.root)),
    body: { root: input.root, contentDir: posix.join(input.root, "content") },
  })) as { module?: string; css?: string; error?: string };
  if (content.error || !content.module) {
    return { stdout: "", stderr: "", exitCode: 0, fallback: `content worker failed: ${content.error ?? "content load failed"}` };
  }

  const astroFiles = await collectAstroSources(reader, input.root);
  const compiled = (await launch({
    id: "compile",
    ...(await compilerModules(reader, input.root, compilerWasm)),
    body: {
      files: astroFiles.map((file) => ({
        filename: file.path,
        normalizedFilename: normalizedFilename(input.root, file.path),
        source: file.source,
      })),
    },
  })) as { files?: Array<{ filename: string; code: string; css: string[]; scripts: unknown[] }>; error?: string };
  if (compiled.error || !compiled.files) {
    return { stdout: "", stderr: "", exitCode: 0, fallback: `compiler worker failed: ${compiled.error ?? "compile failed"}` };
  }
  for (const file of compiled.files) {
    const scripts = (file.scripts ?? []) as Array<{ code?: string } | string>;
    if (!file.filename.includes("/node_modules/") && scripts.some((script) => (typeof script === "string" ? script : script.code)?.trim())) {
      return { stdout: "", stderr: "", exitCode: 0, fallback: `hoisted client script in ${file.filename}` };
    }
  }
  const compiledMap = Object.fromEntries(compiled.files.map((file) => [file.filename, cleanCompiled(file.code)]));
  const cssByFile = Object.fromEntries(compiled.files.map((file) => [file.filename, file.css]));

  const extra = await compileReachableAstro(reader, input.root, compiledMap, launch, compilerWasm);
  if (extra.fallback) return { stdout: "", stderr: "", exitCode: 0, fallback: extra.fallback };
  if (extra.error) return { stdout: "", stderr: "", exitCode: 0, fallback: `compiler worker failed: ${extra.error}` };
  Object.assign(compiledMap, extra.compiled);
  Object.assign(cssByFile, extra.css);

  const imageMeta: Record<string, { width: number; height: number; format: string }> = {};
  const imageFallback = await fillImageMeta(reader, input.root, imageMeta);
  if (imageFallback) return { stdout: "", stderr: "", exitCode: 0, fallback: imageFallback };

  const outputs = new Map<string, Uint8Array>();
  const rolldownGraph = await rolldownModules(reader, input.root, rolldownWasm);
  const cssGraph = await cssModules(reader, input.root, cssWasm);

  for (const page of pages) {
    const bundled = (await launch({
      id: `bundle-${page.route}`,
      compatibilityDate: "2026-06-17",
      ...rolldownGraph,
      body: {
        root: input.root,
        pageFile: page.file,
        compiled: compiledMap,
        contentModule: rewriteContentModule(content.module, input.root),
        assetsModule: astroAssetsModuleSource(),
        imageMeta,
        entrySource: renderEntry(page.file),
      },
    })) as {
      files?: Array<{ fileName: string; code?: string; sourceBase64?: string; type: string }>;
      images?: Array<[string, { ref: string; fileName?: string; meta: { width: number; height: number; format: string }; fsPath: string }]>;
      error?: string;
    };
    if (bundled.error?.includes("uncompiled-astro:") || bundled.error?.includes("css-import:")) {
      const detail = bundled.error.includes("css-import:") ? "CSS import" : "uncompiled .astro import";
      return { stdout: "", stderr: "", exitCode: 0, fallback: `${detail} while bundling ${page.file}` };
    }
    if (bundled.error || !bundled.files) {
      return { stdout: "", stderr: "", exitCode: 0, fallback: `bundler worker failed for ${page.file}: ${bundled.error ?? "bundle failed"}` };
    }
    const chunk = bundled.files.find((file) => file.type === "chunk" && file.code);
    if (!chunk?.code) return { stdout: "", stderr: "", exitCode: 0, fallback: `bundler produced no JavaScript for ${page.file}` };
    const assets = new Map<string, { fileName: string; bytes: Uint8Array }>();
    for (const file of bundled.files) {
      if (file.type === "asset" && file.sourceBase64) {
        assets.set(file.fileName, { fileName: file.fileName, bytes: new Uint8Array(Buffer.from(file.sourceBase64, "base64")) });
      }
    }
    let code = chunk.code;
    const mapped = emittedImageAssets(bundled.images ?? [], assets);
    if (typeof mapped === "string") {
      return { stdout: "", stderr: "", exitCode: 0, fallback: `${mapped} while bundling ${page.file}` };
    }
    const emittedByPath = mapped;
    for (const [fsPath, info] of bundled.images ?? []) {
      const emitted = emittedByPath.get(fsPath);
      if (!emitted) continue;
      code = code.replaceAll(`__ASTRO_ASSET_${fsPath}__`, `/${emitted.fileName.replace(/^\//, "")}`);
    }

    const usedCss = await collectPageCss(reader, input.root, page.file, compiledMap, cssByFile, content.css ?? "");

    const rendered = (await launch({
      id: `render-${page.route}`,
      mainModule: "render.js",
      modules: {
        "render.js": { js: renderWorkerSource() },
        "page.js": { js: code },
      },
      body: { css: "" },
    })) as { html?: string; images?: Array<{ originalPath?: string; hash?: string; finalPath?: string; originalSrcPath?: string }>; error?: string };
    if (rendered.error || !rendered.html) {
      return { stdout: "", stderr: "", exitCode: 0, fallback: `render worker failed for ${page.file}: ${rendered.error ?? "render failed"}` };
    }

    const sheets = usedCss.split("\n\u0000\n");
    const designSheet = sheets[0] ?? "";
    const pageSheet = sheets.slice(1).join("");
    const minified = (await launch({
      id: `css-${page.route}`,
      ...cssGraph,
      body: { pages: { [`${page.route}:design`]: designSheet, [`${page.route}:page`]: pageSheet } },
    })) as { pages?: Record<string, string>; error?: string };
    if (minified.error || !minified.pages) {
      return { stdout: "", stderr: "", exitCode: 0, fallback: `CSS worker failed for ${page.file}: ${minified.error ?? "css failed"}` };
    }
    let html = rendered.html;
    const designCss = minified.pages[`${page.route}:design`] ?? "";
    const pageCss = pageSheet.trim() ? (minified.pages[`${page.route}:page`] ?? "") : "";
    const css = `${designCss}${pageCss}`;
    if (css.trim()) html = html.replace("</head>", `<style>${css}</style></head>`);

    for (const image of rendered.images ?? []) {
      const original = image.originalSrcPath || image.originalPath;
      if (!original) continue;
      const bytes = await readBridgeFile(bridge, original.startsWith("/") ? original : posix.join(input.root, original));
      if (!bytes) continue;
      const transformHash = image.hash || hashTransform({ src: image.originalPath, width: undefined, height: undefined }, "astro/assets/services/noop", ["src"]);
      const bundlerFile =
        emittedByPath.get(original) ??
        emittedByPath.get(original.startsWith("/") ? original : posix.join(input.root, original)) ??
        [...emittedByPath.entries()].find(([key]) => key === original || key.endsWith(original))?.[1];
      if (!bundlerFile) {
        return { stdout: "", stderr: "", exitCode: 0, fallback: `missing bundled image for ${original}` };
      }
      const currentUrl = `/${bundlerFile.fileName.replace(/^\//, "")}`;
      const finalPath = image.finalPath || propsToFilename(currentUrl, transformHash);
      html = rewriteHtmlAssetUrl(html, currentUrl, finalPath);
      outputs.set(finalPath.replace(/^\//, ""), bytes);
    }

    outputs.set(page.outfile, new TextEncoder().encode(html));
  }

  for (const file of await listPublicFiles(reader, input.root)) {
    const bytes = await readBridgeFile(bridge, file.from);
    if (bytes) outputs.set(file.to, bytes);
  }

  const written = await writeDist(bridge, input.root, outputs);
  if (written) return { stdout: "", stderr: "", exitCode: 0, fallback: `failed to write dist: ${written}` };
  const lines = [
    `astro  worker build`,
    ` output: static`,
    ...pages.map((page) => `  ${page.outfile}`),
    `Complete`,
    "",
  ];
  return { stdout: lines.join("\n"), stderr: "", exitCode: 0 };
}

function renderEntry(pageFile: string): string {
  return `export { default } from ${JSON.stringify(pageFile)};
export { experimental_AstroContainer } from "astro/container";
export { installRenderScope, collectPrerenderMetadata } from "astro/app";
`;
}

function cleanCompiled(code: string): string {
  return code
    .replace(/^import\s+["'][^"']+\?astro&type=style[^"']*["'];?\s*$/gm, "")
    .replace(/,?\s*createMetadata as \$\$createMetadata/, "")
    .replace(/export const \$\$metadata = \$\$createMetadata\([\s\S]*?\n\}\);\n?/, "");
}

function rewriteContentModule(source: string, root: string): string {
  return source.replace(/(from\s+["'])([^"']+)(["'])/g, (full, a, spec, b) => {
    if (spec.startsWith("/") || spec.startsWith(".")) {
      const abs = spec.startsWith("/") ? spec : posix.normalize(posix.join(root, "content", spec));
      return `${a}${abs}${b}`;
    }
    return full;
  });
}

/** Replace a bundled asset URL. An empty search string would rewrite every character. */
export function rewriteHtmlAssetUrl(html: string, currentUrl: string, finalPath: string): string {
  if (!currentUrl) return html;
  return html.replaceAll(currentUrl, finalPath);
}

/** Map each source image to the asset Rolldown emitted for that `emitFile` reference. */
export function emittedImageAssets(
  images: Array<[string, { fileName?: string }]>,
  assets: Map<string, { fileName: string; bytes: Uint8Array }>,
): Map<string, { fileName: string; bytes: Uint8Array }> | string {
  const emittedByPath = new Map<string, { fileName: string; bytes: Uint8Array }>();
  for (const [fsPath, info] of images) {
    const fileName = info.fileName;
    const emitted = fileName ? assets.get(fileName) : undefined;
    if (!fileName || !emitted) return `missing emitted asset for ${fsPath}`;
    const url = `/${fileName.replace(/^\//, "")}`;
    emittedByPath.set(fsPath, emitted);
    emittedByPath.set(url, emitted);
  }
  return emittedByPath;
}

export async function collectPageCss(
  reader: DetectReader,
  root: string,
  pageFile: string,
  compiled: Record<string, string>,
  cssByFile: Record<string, string[]>,
  design: string,
): Promise<string> {
  const seen = new Set<string>();
  const parts = [design];
  async function visit(file: string): Promise<void> {
    if (seen.has(file)) return;
    seen.add(file);
    const code = compiled[file] ?? (await readText(reader, file)) ?? "";
    for (const hit of findStaticImports(code)) {
      const resolved = await resolveAstroSpecifier(reader as never, file, hit.spec, root);
      if (!resolved || resolved.includes("/node_modules/astro/")) continue;
      if (compiled[resolved] || resolved.endsWith(".astro") || /\.[cm]?[jt]s$/.test(resolved)) await visit(resolved);
    }
    for (const css of cssByFile[file] ?? []) parts.push(css);
  }
  await visit(pageFile);
  return parts.filter(Boolean).join("\n\u0000\n");
}

async function contentModules(reader: DetectReader & { read: DetectReader["read"] }, root: string) {
  const files = posix.join(root, "node_modules/@asgrd/site/dist/astro/files.js");
  const codegen = posix.join(root, "node_modules/@asgrd/site/dist/astro/codegen.js");
  const core = posix.join(root, "node_modules/@asgrd/site/dist/core/index.js");
  const entry = `${contentWorkerSource()}`.replace('from "./site-files.js"', `from ${JSON.stringify(files)}`).replace('from "./site-codegen.js"', `from ${JSON.stringify(codegen)}`).replace('from "./site-core.js"', `from ${JSON.stringify(core)}`);
  const graph = await collectWorkerModules(reader as never, {
    root,
    entryName: "content.js",
    entrySource: entry,
    extra: { "fs-promises.js": fsPromisesShimSource() },
  });
  return { mainModule: graph.mainModule, modules: graph.modules };
}

async function compilerModules(reader: DetectReader, root: string, wasm: ArrayBuffer) {
  const graph = await collectWorkerModules(reader as never, {
    root,
    entryName: "compile.js",
    entrySource: compilerWorkerSource(),
    wasm: { "./astro-compiler.wasm": wasm, "astro-compiler.wasm": wasm },
  });
  return { mainModule: "compile.js", modules: graph.modules };
}

async function rolldownModules(reader: DetectReader, root: string, wasm: ArrayBuffer) {
  const graph = await collectWorkerModules(reader as never, {
    root,
    entryName: "bundle.js",
    entrySource: rolldownWorkerSource(),
    wasm: { "@rolldown/workerd/rolldown.wasm": wasm },
  });
  for (const [name, mod] of Object.entries(graph.modules)) {
    if ("js" in mod && mod.js.includes("await startDefaultInstance")) {
      graph.modules[name] = { js: "export {};\n" };
    }
  }
  graph.modules["@rolldown/workerd/rolldown.wasm"] = { wasm };
  return { mainModule: "bundle.js", modules: graph.modules };
}

async function cssModules(reader: DetectReader, root: string, wasm: ArrayBuffer) {
  const graph = await collectWorkerModules(reader as never, {
    root,
    entryName: "css.js",
    entrySource: cssWorkerSource(),
    wasm: { "./lightningcss.wasm": wasm, "lightningcss.wasm": wasm },
  });
  return { mainModule: "css.js", modules: graph.modules };
}

async function compileReachableAstro(
  reader: DetectReader,
  root: string,
  compiledMap: Record<string, string>,
  launch: AstroWorkerLaunch,
  compilerWasm: ArrayBuffer,
): Promise<{ compiled: Record<string, string>; css: Record<string, string[]>; fallback?: string; error?: string }> {
  const compiled: Record<string, string> = {};
  const css: Record<string, string[]> = {};
  const seen = new Set<string>(Object.keys(compiledMap));
  const queue = [...Object.keys(compiledMap)];
  const missing: Array<{ path: string; source: string }> = [];

  while (queue.length) {
    const file = queue.pop()!;
    const code = compiledMap[file] ?? compiled[file] ?? (await readText(reader, file));
    if (!code) continue;
    for (const hit of findStaticImports(code)) {
      if (hit.spec.startsWith("node:") || hit.spec.startsWith("astro:") || hit.spec.startsWith("asgard:") || hit.spec.startsWith("virtual:")) {
        continue;
      }
      const resolved = await resolveAstroSpecifier(reader as never, file, hit.spec, root);
      if (!resolved) {
        if (hit.spec.endsWith(".astro") && !hit.spec.includes("${")) {
          return { compiled, css, fallback: `unresolved .astro import "${hit.spec}" from ${file}` };
        }
        continue;
      }
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (resolved.endsWith(".astro")) {
        const source = await readText(reader, resolved);
        if (!source) return { compiled, css, fallback: `could not read .astro file ${resolved}` };
        missing.push({ path: resolved, source });
      } else if (/\.[cm]?[jt]s$/.test(resolved)) {
        queue.push(resolved);
      }
    }
  }

  if (!missing.length) return { compiled, css };
  const result = (await launch({
    id: "compile-extra",
    ...(await compilerModules(reader, root, compilerWasm)),
    body: {
      files: missing.map((file) => ({
        filename: file.path,
        normalizedFilename: normalizedFilename(root, file.path),
        source: file.source,
      })),
    },
  })) as { files?: Array<{ filename: string; code: string; css: string[]; scripts: unknown[] }>; error?: string };
  if (result.error || !result.files) return { compiled, css, error: result.error ?? "compile failed" };
  for (const file of result.files) {
    const scripts = (file.scripts ?? []) as Array<{ code?: string } | string>;
    if (!file.filename.includes("/node_modules/") && scripts.some((script) => (typeof script === "string" ? script : script.code)?.trim())) {
      return { compiled, css, fallback: `hoisted client script in ${file.filename}` };
    }
    compiled[file.filename] = cleanCompiled(file.code);
    css[file.filename] = file.css;
    compiledMap[file.filename] = compiled[file.filename]!;
    queue.push(file.filename);
  }
  if (queue.length) {
    const again = await compileReachableAstro(reader, root, compiledMap, launch, compilerWasm);
    Object.assign(compiled, again.compiled);
    Object.assign(css, again.css);
    return { compiled, css, fallback: again.fallback, error: again.error };
  }
  return { compiled, css };
}

async function readText(reader: DetectReader, path: string): Promise<string | null> {
  const bytes = await reader.read(path);
  if (!bytes) return null;
  return new TextDecoder().decode(bytes);
}

async function collectAstroSources(reader: DetectReader, root: string): Promise<Array<{ path: string; source: string }>> {
  const files: Array<{ path: string; source: string }> = [];
  await walkAstro(reader, posix.join(root, "src"), files);
  const components = posix.join(root, "node_modules/@asgrd/site/components");
  await walkAstro(reader, components, files);
  const astroComponents = posix.join(root, "node_modules/astro/components");
  await walkAstro(reader, astroComponents, files);
  return files;
}

async function walkAstro(reader: DetectReader, dir: string, out: Array<{ path: string; source: string }>): Promise<void> {
  const listed = reader.readdir ? await reader.readdir(dir) : null;
  if (!listed) return;
  for (const entry of listed) {
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") await walkAstro(reader, child, out);
    else if (entry.name.endsWith(".astro")) {
      const bytes = await reader.read(child);
      if (bytes) out.push({ path: child, source: new TextDecoder().decode(bytes) });
    }
  }
}

export async function fillImageMeta(
  reader: DetectReader,
  root: string,
  out: Record<string, { width: number; height: number; format: string }>,
): Promise<string | null> {
  const files: string[] = [];
  await walkAll(reader, posix.join(root, "content"), files);
  await walkAll(reader, posix.join(root, "src"), files);
  for (const file of files) {
    if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(file)) continue;
    const bytes = await reader.read(file);
    if (!bytes) continue;
    const size = imageSize(bytes, file);
    if (!size) return `could not read image size for ${file}`;
    out[file] = { width: size.width, height: size.height, format: imageFormat(file) };
  }
  return null;
}

async function walkAll(reader: DetectReader, dir: string, out: string[]): Promise<void> {
  const listed = reader.readdir ? await reader.readdir(dir) : null;
  if (!listed) return;
  for (const entry of listed) {
    const child = posix.join(dir, entry.name);
    if (entry.kind === "dir") await walkAll(reader, child, out);
    else out.push(child);
  }
}

export async function writeDist(bridge: FsBridge, root: string, outputs: Map<string, Uint8Array>): Promise<string | null> {
  const dist = posix.join(root, "dist");
  const tmp = posix.join(root, ".mjolnir-astro-dist");
  const fail = async (message: string) => {
    await bridge.call("rm", { path: tmp, recursive: true, force: true });
    return message;
  };
  const removedTmp = await bridge.call("rm", { path: tmp, recursive: true, force: true });
  if (removedTmp.error) return removedTmp.message ?? removedTmp.error;
  const made = await bridge.call("mkdir", { path: tmp, recursive: true });
  if (made.error) return fail(made.message ?? made.error);
  for (const [rel, bytes] of outputs) {
    const path = posix.join(tmp, rel);
    const dir = await bridge.call("mkdir", { path: posix.dirname(path), recursive: true });
    if (dir.error) return fail(dir.message ?? dir.error);
    if (bytes.byteLength <= FS_MESSAGE_BYTES) {
      const wrote = await bridge.call("write", { path, dataBase64: Buffer.from(bytes).toString("base64") });
      if (wrote.error) return fail(wrote.message ?? wrote.error);
    } else {
      const wrote = await bridge.call("write", { path, dataBase64: Buffer.from(bytes.subarray(0, FS_MESSAGE_BYTES)).toString("base64") });
      if (wrote.error) return fail(wrote.message ?? wrote.error);
      let offset = FS_MESSAGE_BYTES;
      while (offset < bytes.byteLength) {
        const slice = bytes.subarray(offset, offset + FS_MESSAGE_BYTES);
        const appended = await bridge.call("append", { path, dataBase64: Buffer.from(slice).toString("base64") });
        if (appended.error) return fail(appended.message ?? appended.error);
        offset += slice.byteLength;
      }
    }
  }
  const removedDist = await bridge.call("rm", { path: dist, recursive: true, force: true });
  if (removedDist.error) return fail(removedDist.message ?? removedDist.error);
  const renamed = await bridge.call("rename", { path: tmp, to: dist });
  if (renamed.error) return fail(renamed.message ?? renamed.error);
  return null;
}

function fsPromisesShimSource(): string {
  return `
const fs = () => {
  if (!globalThis.__mjolnirFs) throw new Error("fs/promises shim is not installed");
  return globalThis.__mjolnirFs;
};
export const readFile = (...args) => fs().readFile(...args);
export const stat = (...args) => fs().stat(...args);
export const readdir = (...args) => fs().readdir(...args);
export const writeFile = (...args) => fs().writeFile(...args);
export default { readFile, stat, readdir, writeFile };
`;
}

async function readRequired(bridge: FsBridge, path: string): Promise<ArrayBuffer> {
  const bytes = await readBridgeFile(bridge, path);
  if (!bytes) throw new Error(`cannot read ${path}`);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function bridgeReader(bridge: FsBridge): DetectReader & {
  read: (path: string) => Promise<Uint8Array | null>;
  readdir: (path: string) => Promise<Array<{ name: string; kind: string }> | null>;
  stat: (path: string) => Promise<{ kind: string; target?: string } | null>;
} {
  return {
    async stat(path) {
      const lstated = await bridge.call("lstat", { path });
      if (lstated.error || !lstated.stat) return null;
      if (lstated.stat.kind === "symlink") {
        const link = await bridge.call("readlink", { path });
        return { kind: "symlink", target: link.target };
      }
      return { kind: lstated.stat.kind };
    },
    async read(path) {
      return readBridgeFile(bridge, path);
    },
    async readdir(path) {
      const listed = await bridge.call("readdir", { path });
      if (listed.error) return null;
      return listed.entries ?? [];
    },
  };
}

export async function resolveForWorker(bridge: FsBridge, root: string, from: string, spec: string): Promise<string | null> {
  return resolveAstroSpecifier(bridgeReader(bridge), from, spec, root);
}
