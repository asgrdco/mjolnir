/** Shared fetch bridge used by every Astro Dynamic Worker. */
export const ASTRO_BRIDGE_SOURCE = `
function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function base64ToBytes(value) {
  const binary = atob(value || "");
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}
function remoteFs(host, token) {
  async function call(op, payload) {
    const response = await fetch(host, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, op, payload }),
    });
    const body = await response.json();
    if (body.error) {
      const error = new Error(body.message || body.error);
      error.code = body.error;
      throw error;
    }
    return body;
  }
  async function readAll(path) {
    const stated = await call("stat", { path });
    const size = stated.stat?.size ?? 0;
    if (size <= 1024 * 1024) return base64ToBytes((await call("read", { path })).dataBase64);
    const chunks = [];
    let offset = 0;
    while (offset < size) {
      const length = Math.min(1024 * 1024, size - offset);
      const message = await call("read", { path, offset, length });
      const chunk = base64ToBytes(message.dataBase64);
      chunks.push(chunk);
      offset += chunk.byteLength;
      if (!chunk.byteLength) break;
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
    return out;
  }
  const promises = {
    async readFile(path, options) {
      const bytes = await readAll(path);
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (encoding === "utf8" || encoding === "utf-8") return new TextDecoder().decode(bytes);
      return bytes;
    },
    async writeFile(path, data) {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
      await call("write", { path, dataBase64: bytesToBase64(bytes) });
    },
    async stat(path) {
      const stat = (await call("stat", { path })).stat;
      return {
        ...stat,
        isFile: () => stat.kind === "file",
        isDirectory: () => stat.kind === "dir",
        isSymbolicLink: () => stat.kind === "symlink",
      };
    },
    async readdir(path, options) {
      const entries = (await call("readdir", { path })).entries ?? [];
      if (!options?.withFileTypes) return entries.map((entry) => entry.name);
      return entries.map((entry) => ({
        name: entry.name,
        isFile: () => entry.kind === "file",
        isDirectory: () => entry.kind === "dir",
        isSymbolicLink: () => entry.kind === "symlink",
      }));
    },
    async mkdir(path, options) { await call("mkdir", { path, recursive: options?.recursive === true }); },
  };
  return { call, readAll, promises };
}
`;

export function contentWorkerSource(): string {
  return `${ASTRO_BRIDGE_SOURCE}
import { loadSite } from "./site-files.js";
import { generateModule, formatErrors } from "./site-codegen.js";
import { designCss } from "./site-core.js";

export default {
  async fetch(request) {
    const input = await request.json();
    const fs = remoteFs(input.host, input.token);
    globalThis.__mjolnirFs = fs.promises;
    const site = await loadSite(input.contentDir);
    if (site.errors.length) {
      return Response.json({ error: formatErrors(input.root, site.errors) });
    }
    const module = generateModule(site.entries);
    const css = site.design.tokens ? designCss(site.design.tokens, site.design.presets) : "";
    return Response.json({ module, css });
  },
};
`;
}

export function compilerWorkerSource(): string {
  return `
import wasmModule from "./astro-compiler.wasm";
import { WASI } from "@tybys/wasm-util";
import { instantiateNapiModuleSync, getDefaultContext } from "@napi-rs/wasm-runtime";

let binding;
function loadBinding() {
  if (binding) return binding;
  const memory = new WebAssembly.Memory({ initial: 981, maximum: 2048, shared: true });
  const wasi = new WASI({ version: "preview1" });
  const loaded = instantiateNapiModuleSync(wasmModule, {
    context: getDefaultContext(),
    asyncWorkPoolSize: 0,
    wasi,
    overwriteImports(importObject) {
      importObject.env = { ...importObject.env, ...importObject.napi, ...importObject.emnapi, memory };
      return importObject;
    },
    beforeInit({ instance }) {
      for (const name of Object.keys(instance.exports)) {
        if (name.startsWith("__napi_register__")) instance.exports[name]();
      }
    },
  });
  binding = loaded.napiModule.exports;
  return binding;
}

function mapOptions(options) {
  const compact = options.compact === true ? "html" : options.compact === "jsx" ? "jsx" : "none";
  return {
    filename: options.filename,
    normalizedFilename: options.normalizedFilename,
    internalURL: options.internalURL,
    compact,
    resultScopedSlot: options.resultScopedSlot,
    scopedStyleStrategy: options.scopedStyleStrategy,
    resolvePathProvided: true,
  };
}

export default {
  async fetch(request) {
    try {
      const input = await request.json();
      const api = loadBinding();
      const files = [];
      for (const file of input.files) {
        const result = api.compileAstroSync(file.source, mapOptions({
          compact: "jsx",
          filename: file.filename,
          normalizedFilename: file.normalizedFilename,
          internalURL: "astro/compiler-runtime",
          scopedStyleStrategy: "attribute",
          resultScopedSlot: true,
        }));
        const error = (result.diagnostics || []).find((diag) => diag.severity === "error" || diag.severity === 1);
        if (error) return Response.json({ error: file.filename + ": " + (error.text || error.message || "compile error") });
        files.push({
          filename: file.filename,
          code: result.code,
          css: result.css || [],
          scope: result.scope,
          scripts: result.scripts || [],
        });
      }
      return Response.json({ files, memoryBytes: 0 });
    } catch (error) {
      return Response.json({ error: String(error && error.stack || error) });
    }
  },
};
`;
}

export function rolldownWorkerSource(): string {
  return `${ASTRO_BRIDGE_SOURCE}
import { createInstance, withInstance } from "@rolldown/workerd";
import wasmModule from "@rolldown/workerd/rolldown.wasm";

export default {
  async fetch(request) {
    const input = await request.json();
    const fs = remoteFs(input.host, input.token);
    const instance = await createInstance(wasmModule, { maximumMemoryPages: 1600 });
    try {
      const result = await withInstance(instance, async () => {
        const { rolldown } = await import("@rolldown/workerd");
        const compiled = new Map(Object.entries(input.compiled));
        const images = new Map();
        const plugin = astroPlugin(input, fs, compiled, images);
        const bundle = await rolldown({
          input: "virtual:page-entry",
          plugins: [plugin],
          preserveEntrySignatures: "strict",
          transform: {
            define: {
              "import.meta.env.DEV": "false",
              "import.meta.env.PROD": "true",
              "import.meta.env.SSR": "true",
              "import.meta.env.BASE_URL": JSON.stringify("/"),
              "import.meta.env.ASSETS_PREFIX": "undefined",
              "import.meta.env.SITE": "undefined",
              "process.env.NODE_ENV": JSON.stringify("production"),
            },
          },
          resolve: { conditionNames: ["workerd", "worker", "import", "module", "production", "browser", "default"] },
        });
        try {
          const generated = await bundle.generate({
            format: "esm",
            assetFileNames: "_astro/[name].[hash][extname]",
            codeSplitting: false,
          });
          const files = [];
          for (const item of generated.output) {
            if (item.type === "chunk") files.push({ fileName: item.fileName, code: item.code, type: "chunk" });
            else files.push({ fileName: item.fileName, sourceBase64: bytesToBase64(item.source instanceof Uint8Array ? item.source : new TextEncoder().encode(String(item.source))), type: "asset" });
          }
          const emitted = [];
          for (const [id, info] of images.entries()) {
            const fileName = info.fileName;
            if (!fileName) throw new Error("astro: image asset was not emitted for " + id);
            emitted.push([id, { ...info, fileName }]);
          }
          return { files, images: emitted };
        } finally {
          await bundle.close();
        }
      });
      return Response.json(result);
    } catch (error) {
      return Response.json({ error: String(error && error.stack || error) });
    } finally {
      await instance.dispose();
    }
  },
};

function astroPlugin(input, fs, compiled, images) {
  return {
    name: "mjolnir-astro",
    async resolveId(spec, importer) {
      if (spec === "virtual:page-entry") return spec;
      if (spec === "asgard:content") return "\\0asgard:content";
      if (spec === "asgard:design.css") return "\\0asgard:design.css";
      if (spec === "astro:assets") return "\\0astro:assets";
      if (spec === "virtual:image-service") return resolveFrom(fs, input, input.pageFile, "astro/assets/services/noop");
      if (spec.includes("?astro&type=style")) return spec;
      if (spec.startsWith("\\0")) return spec;
      const from = importer && importer.startsWith("/") ? importer : input.pageFile;
      const resolved = await resolveFrom(fs, input, from, spec);
      return resolved;
    },
    async load(id) {
      if (id === "virtual:page-entry") {
        return { code: input.entrySource, moduleType: "js" };
      }
      if (id === "\\0asgard:content") return { code: input.contentModule, moduleType: "js" };
      if (id === "\\0asgard:design.css") return { code: "export default undefined;\\n", moduleType: "js" };
      if (id === "\\0virtual:image-service") {
        return { code: "export default { propertiesToHash: ['src'], validateOptions: async (o) => o, transform: async (buf) => ({ data: buf }) };\\n", moduleType: "js" };
      }
      if (id === "\\0astro:assets") return { code: input.assetsModule, moduleType: "js" };
      if (id.includes("?astro&type=style")) return { code: "export default undefined;\\n", moduleType: "js" };
      if (compiled.has(id)) return { code: compiled.get(id), moduleType: "js" };
      if (/\\.(png|jpe?g|gif|webp|svg|avif)$/i.test(id)) {
        const bytes = await fs.readAll(id);
        const meta = input.imageMeta[id] || { width: 0, height: 0, format: "jpeg" };
        const ref = this.emitFile({ type: "asset", name: id.split("/").pop(), source: bytes });
        images.set(id, { ref, meta, fsPath: id });
        return {
          code: "const asset = { src: " + JSON.stringify("__ASTRO_ASSET_" + id + "__") + ", width: " + meta.width + ", height: " + meta.height + ", format: " + JSON.stringify(meta.format) + " }; Object.defineProperty(asset, 'fsPath', { value: " + JSON.stringify(id) + " }); export default asset;\\n",
          moduleType: "js",
        };
      }
      if (id.endsWith(".astro")) {
        const compiledCode = compiled.get(id);
        if (compiledCode) return { code: compiledCode, moduleType: "js" };
        throw new Error("uncompiled-astro:" + id);
      }
      const bytes = await fs.readAll(id);
      const text = new TextDecoder().decode(bytes);
      if (id.endsWith(".json")) return { code: "export default " + text + ";\\n", moduleType: "js" };
      if (id.endsWith(".css")) throw new Error("css-import:" + id);
      return { code: text, moduleType: id.endsWith(".ts") || id.endsWith(".mts") ? "ts" : "js" };
    },
    resolveFileUrl({ fileName }) {
      return "/" + fileName;
    },
    generateBundle() {
      for (const info of images.values()) {
        info.fileName = this.getFileName(info.ref);
      }
    },
  };
}

async function resolveFrom(fs, input, from, spec) {
  const response = await fetch(input.host, {
    method: "POST",
    body: JSON.stringify({ token: input.token, op: "resolve", payload: { from, spec, root: input.root } }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.message || body.error);
  return body.text;
}
`;
}

export function cssWorkerSource(): string {
  return `
import wasmModule from "./lightningcss.wasm";
import init, { transform } from "lightningcss-wasm";

let ready;
async function ensure() {
  if (!ready) ready = init(Promise.resolve(wasmModule));
  await ready;
}

export default {
  async fetch(request) {
    try {
      const input = await request.json();
      await ensure();
      const pages = {};
      for (const [route, css] of Object.entries(input.pages)) {
        const result = transform({ filename: "page.css", code: new TextEncoder().encode(css), minify: true });
        pages[route] = new TextDecoder().decode(result.code) + "\\n";
      }
      return Response.json({ pages });
    } catch (error) {
      return Response.json({ error: String(error && error.stack || error) });
    }
  },
};
`;
}

export function renderWorkerSource(): string {
  return `
import { AsyncLocalStorage } from "node:async_hooks";

export default {
  async fetch(request) {
    try {
      const input = await request.json();
      const module = await import("./page.js");
      const Page = module.default;
      const experimental_AstroContainer = module.experimental_AstroContainer;
      const installRenderScope = module.installRenderScope;
      const collectPrerenderMetadata = module.collectPrerenderMetadata;
      installRenderScope(new AsyncLocalStorage());
      const container = await experimental_AstroContainer.create();
      const rendered = await collectPrerenderMetadata(() => container.renderToString(Page, { partial: false }));
      let html = rendered.value;
      if (!html.startsWith("<!DOCTYPE html>")) html = "<!DOCTYPE html>" + html;
      if (input.css) {
        html = html.replace("</head>", "<style>" + input.css + "</style></head>");
      }
      const images = rendered.metadata?.staticImages ?? [];
      return Response.json({ html, images });
    } catch (error) {
      return Response.json({ error: String(error && error.stack || error) });
    }
  },
};

async function loadScope() {
  try {
    const app = await import("astro/app");
    return { installRenderScope: app.installRenderScope, collectPrerenderMetadata: app.collectPrerenderMetadata };
  } catch {
    return {
      installRenderScope() {},
      async collectPrerenderMetadata(fn) { return { value: await fn(), metadata: { staticImages: [] } }; },
    };
  }
}
`;
}

/** Virtual `astro:assets` module used by the SSR bundle. */
export function astroAssetsModuleSource(): string {
  return `
import { getImage as getImageInternal, getConfiguredImageService as getConfiguredImageServiceInternal } from "astro/assets";
import { inferRemoteSize as inferRemoteSizeInternal } from "astro/assets/utils/inferRemoteSize.js";
export { default as Image } from "astro/components/Image.astro";
export { default as Picture } from "astro/components/Picture.astro";
export { isLocalService } from "astro/assets";
export const imageConfig = {
  endpoint: { route: "/_image" },
  service: { entrypoint: "astro/assets/services/noop", config: {} },
  domains: [],
  remotePatterns: [],
};
Object.defineProperties(imageConfig, {
  staticImageConfig: {
    value: { base: "/", assetsDir: "_astro" },
    enumerable: false,
    configurable: true,
  },
});
const logger = { info() {}, warn() {}, error() {} };
export const getImage = async (options) => getImageInternal(options, imageConfig, logger);
export const getConfiguredImageService = async () => getConfiguredImageServiceInternal();
export const inferRemoteSize = async (url) => inferRemoteSizeInternal(url, imageConfig);
`;
}
