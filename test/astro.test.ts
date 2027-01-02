import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { assembleMjolnir, type DefaultShellModules } from "../src/assemble.js";
import {
  astroCommand,
  ensureAstroHandler,
  resetAstroHandlerForTests,
  setAstroEnabled,
} from "../src/node/astro-command.js";
import { astroRootArg, projectNeedsAstroFallback, unsupportedAstroConfig, unsupportedAstroReason } from "../src/node/astro-detect.js";
import { collectPageCss, emittedImageAssets, fillImageMeta, rewriteHtmlAssetUrl, writeDist } from "../src/node/astro-job.js";
import type { FsBridge } from "../src/node/promise-fs.js";
import { hashTransform, imageSize, jpegSize, shorthash } from "../src/node/astro-hash.js";
import { collectWorkerModules } from "../src/node/astro-modules.js";
import { discoverPages, normalizedFilename, pageRoute } from "../src/node/astro-pages.js";
import { resolveAstroSpecifier } from "../src/node/astro-resolve.js";
import { resetWorkerCliHandlers } from "../src/node/cli-handlers.js";
import { npmCommand, npxCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import type { PackageBucket } from "../src/node/r2.js";
import { memoryBucket } from "./memory-bucket.js";

function memoryReader(files: Record<string, string | Uint8Array>) {
  const dirs = new Set<string>(["/"]);
  for (const path of Object.keys(files)) {
    let current = path;
    while (current !== "/") {
      const parent = current.slice(0, current.lastIndexOf("/")) || "/";
      dirs.add(parent);
      current = parent;
    }
  }
  return {
    async stat(path: string) {
      if (files[path]) return { kind: "file" as const };
      if (dirs.has(path)) return { kind: "dir" as const };
      return null;
    },
    async read(path: string) {
      const value = files[path];
      if (value == null) return null;
      return typeof value === "string" ? new TextEncoder().encode(value) : value;
    },
    async readdir(path: string) {
      if (!dirs.has(path) && path !== "/") return null;
      const prefix = path === "/" ? "/" : `${path}/`;
      const names = new Map<string, "file" | "dir">();
      for (const file of Object.keys(files)) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const [name, ...more] = rest.split("/");
        if (!name) continue;
        names.set(name, more.length ? "dir" : "file");
      }
      for (const dir of dirs) {
        if (!dir.startsWith(prefix) || dir === path) continue;
        const rest = dir.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        names.set(rest, "dir");
      }
      return [...names.entries()].map(([name, kind]) => ({ name, kind }));
    },
  };
}

describe("astro command subset", () => {
  it("accepts astro build and rejects other subcommands and flags", () => {
    expect(unsupportedAstroReason(["build"])).toBeNull();
    expect(unsupportedAstroReason(["build", "--root", "site"])).toBeNull();
    expect(unsupportedAstroReason(["--help"])).toBe('unsupported command "--help"');
    expect(unsupportedAstroReason(["--version"])).toBe('unsupported command "--version"');
    expect(unsupportedAstroReason(["dev"])).toBe('unsupported command "dev"');
    expect(unsupportedAstroReason(["preview"])).toBe('unsupported command "preview"');
    expect(unsupportedAstroReason(["check"])).toBe('unsupported command "check"');
    expect(unsupportedAstroReason(["sync"])).toBe('unsupported command "sync"');
    expect(unsupportedAstroReason(["build", "--watch"])).toBe('unsupported flag "--watch"');
    expect(unsupportedAstroReason(["build", "--outDir", "out"])).toBe('unsupported flag "--outDir"');
    expect(astroRootArg(["build", "--root", "site"], "/workspace")).toBe("/workspace/site");
  });
});

describe("astro page discovery", () => {
  it("maps index and nested pages to directory output", async () => {
    expect(pageRoute("/workspace/src/pages/index.astro", "index.astro")).toEqual({
      file: "/workspace/src/pages/index.astro",
      route: "/",
      outfile: "index.html",
    });
    expect(pageRoute("/workspace/src/pages/about.astro", "about.astro").outfile).toBe("about/index.html");
    expect(pageRoute("/workspace/src/pages/blog/index.astro", "blog/index.astro").outfile).toBe("blog/index.html");
    expect(pageRoute("/workspace/src/pages/404.astro", "404.astro").outfile).toBe("404.html");
    expect(pageRoute("/workspace/src/pages/500.astro", "500.astro").outfile).toBe("500.html");
    expect(normalizedFilename("/workspace", "/workspace/src/pages/index.astro")).toBe("/src/pages/index.astro");
    const reader = memoryReader({
      "/workspace/src/pages/index.astro": "<html></html>",
      "/workspace/src/pages/about.astro": "<html></html>",
      "/workspace/src/pages/blog/index.astro": "<html></html>",
      "/workspace/src/pages/404.astro": "<html></html>",
      "/workspace/src/pages/_draft.astro": "<html></html>",
      "/workspace/src/pages/_components/Card.astro": "<html></html>",
    });
    const pages = await discoverPages(reader, "/workspace");
    expect(pages.map((page) => page.outfile)).toEqual(["index.html", "404.html", "about/index.html", "blog/index.html"]);
  });
});

describe("astro project fallback", () => {
  const supported = {
    "/site/package.json": JSON.stringify({ dependencies: { astro: "^7.4.5", "@asgrd/site": "^0.2.0" } }),
    "/site/astro.config.mjs": `import asgardSite from "@asgrd/site";\nimport { defineConfig } from "astro/config";\nexport default defineConfig({ integrations: [asgardSite()] });\n`,
    "/site/src/pages/index.astro": "<html><body>hi</body></html>",
    "/site/node_modules/@astrojs/compiler-binding-wasm32-wasi/astro.wasm32-wasi.wasm": "wasm",
    "/site/node_modules/@rolldown/workerd/dist/rolldown-binding.wasm32-emscripten.wasm": "wasm",
    "/site/node_modules/lightningcss-wasm/lightningcss_node.wasm": "wasm",
    "/site/node_modules/@asgrd/site/dist/astro/files.js": `import { readdir, readFile, stat } from "node:fs/promises";\n`,
  };

  it("accepts a static asgard-site project", async () => {
    expect(await projectNeedsAstroFallback(memoryReader(supported), "/site")).toBeNull();
  });

  it("falls back for markdown, client scripts, adapters, and missing wasm", async () => {
    expect(await projectNeedsAstroFallback(memoryReader({ ...supported, "/site/src/pages/post.md": "# hi" }), "/site")).toBe(
      "Markdown page src/pages/post.md",
    );
    expect(
      await projectNeedsAstroFallback(memoryReader({ ...supported, "/site/src/pages/index.astro": "<script>alert(1)</script>" }), "/site"),
    ).toBe("client script in src/pages/index.astro");
    expect(
      await projectNeedsAstroFallback(
        memoryReader({
          ...supported,
          "/site/package.json": JSON.stringify({ dependencies: { astro: "^7", "@asgrd/site": "^0.2", "@astrojs/cloudflare": "^12" } }),
        }),
        "/site",
      ),
    ).toBe("adapter dependency @astrojs/cloudflare");
    const { ["/site/node_modules/lightningcss-wasm/lightningcss_node.wasm"]: _, ...missing } = supported;
    expect(await projectNeedsAstroFallback(memoryReader(missing), "/site")).toBe("missing lightningcss-wasm");
    expect(await projectNeedsAstroFallback(memoryReader({ ...supported, "/site/src/pages/sitemap.xml.ts": "export function GET() {}" }), "/site")).toBe(
      "non-Astro page src/pages/sitemap.xml.ts",
    );
    expect(
      await projectNeedsAstroFallback(memoryReader({ ...supported, "/site/src/pages/index.astro": 'import "../styles/global.css";\n<html></html>' }), "/site"),
    ).toBe("CSS import in src/pages/index.astro");
    expect(
      await projectNeedsAstroFallback(
        memoryReader({
          ...supported,
          "/site/astro.config.mjs": `import asgardSite from "@asgrd/site";\nimport { defineConfig } from "astro/config";\nexport default defineConfig({ base: "/docs", integrations: [asgardSite()] });\n`,
        }),
        "/site",
      ),
    ).toBe('config key "base" in astro.config.mjs');
    expect(
      unsupportedAstroConfig(
        `import asgardSite from "@asgrd/site";\nimport sitemap from "@astrojs/sitemap";\nexport default defineConfig({ integrations: [asgardSite({ pages: ["a"] }), sitemap()] });\n`,
      ),
    ).toBe('integration "sitemap" in astro config');
    expect(
      await projectNeedsAstroFallback(
        memoryReader({ ...supported, "/site/src/pages/_draft.astro": "<script>alert(1)</script>" }),
        "/site",
      ),
    ).toBeNull();
    expect(await projectNeedsAstroFallback(memoryReader({ ...supported, "/site/src/pages/legacy.html": "<html></html>" }), "/site")).toBe(
      "non-Astro page src/pages/legacy.html",
    );
    expect(
      unsupportedAstroConfig(
        `import asgardSite from "@asgrd/site";\nconst shared = { base: "/docs" };\nexport default defineConfig({ ...shared, integrations: [asgardSite()] });\n`,
      ),
    ).toBe("spread, shorthand, or computed key in astro config");
  });
});

describe("astro review fixes", () => {
  it("collects scoped CSS from a child component imported by relative path", async () => {
    const reader = memoryReader({
      "/site/src/pages/about.astro": `---\nimport Note from "../components/Note.astro";\n---\n<Note />`,
      "/site/src/components/Note.astro": `<p class="note"><slot /></p>`,
    });
    const css = await collectPageCss(
      reader,
      "/site",
      "/site/src/pages/about.astro",
      {
        "/site/src/pages/about.astro": `import Note from "../components/Note.astro";\nexport default Note;`,
        "/site/src/components/Note.astro": `export default function Note() {}`,
      },
      {
        "/site/src/pages/about.astro": ["body{margin:0}"],
        "/site/src/components/Note.astro": [".note{color:red}"],
      },
      ":root{--x:1}",
    );
    expect(css).toContain(".note{color:red}");
    expect(css).toContain("body{margin:0}");
    expect(css.indexOf(".note{color:red}")).toBeLessThan(css.indexOf("body{margin:0}"));
  });

  it("maps hero.jpg and hero-wide.jpg to their own emitted assets", () => {
    const assets = new Map([
      ["_astro/hero.aaa.jpg", { fileName: "_astro/hero.aaa.jpg", bytes: new Uint8Array([1]) }],
      ["_astro/hero-wide.bbb.jpg", { fileName: "_astro/hero-wide.bbb.jpg", bytes: new Uint8Array([2]) }],
    ]);
    const mapped = emittedImageAssets(
      [
        ["/site/content/hero.jpg", { fileName: "_astro/hero.aaa.jpg" }],
        ["/site/content/hero-wide.jpg", { fileName: "_astro/hero-wide.bbb.jpg" }],
      ],
      assets,
    );
    expect(mapped).not.toBeTypeOf("string");
    if (typeof mapped === "string") return;
    expect(mapped.get("/site/content/hero.jpg")?.fileName).toBe("_astro/hero.aaa.jpg");
    expect(mapped.get("/site/content/hero-wide.jpg")?.fileName).toBe("_astro/hero-wide.bbb.jpg");
    expect(emittedImageAssets([["/site/content/hero.jpg", {}]], assets)).toBe("missing emitted asset for /site/content/hero.jpg");
  });

  it("does not rewrite HTML when the bundled image URL is missing", () => {
    const html = "<img src=\"/_astro/hero.aaa.jpg\">";
    expect(rewriteHtmlAssetUrl(html, "", "/_astro/hero.aaa_hash.jpg")).toBe(html);
    expect(rewriteHtmlAssetUrl(html, "/_astro/hero.aaa.jpg", "/_astro/hero.aaa_hash.jpg")).toBe(
      "<img src=\"/_astro/hero.aaa_hash.jpg\">",
    );
  });

  it("leaves the previous dist in place when a write fails", async () => {
    const files = new Map<string, string>([["/site/dist/index.html", "old"]]);
    const bridge: FsBridge = {
      async call(op, payload) {
        const path = String(payload.path ?? "");
        if (op === "write" && path.includes(".mjolnir-astro-dist")) return { error: "ENOSPC", message: "disk full" };
        if (op === "rm") {
          for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
          return { ok: true };
        }
        if (op === "mkdir") return { ok: true };
        if (op === "write") {
          files.set(path, String(payload.dataBase64 ?? ""));
          return { ok: true };
        }
        if (op === "rename") return { ok: true };
        return { error: "ENOSYS", message: op };
      },
    };
    const error = await writeDist(bridge, "/site", new Map([["index.html", new TextEncoder().encode("new")]]));
    expect(error).toMatch(/disk full/);
    expect(files.get("/site/dist/index.html")).toBe("old");
  });

  it("falls back when an image header cannot be read", async () => {
    const reader = memoryReader({
      "/site/src/logo.png": "not-a-png",
    });
    const meta: Record<string, { width: number; height: number; format: string }> = {};
    expect(await fillImageMeta(reader, "/site", meta)).toBe("could not read image size for /site/src/logo.png");
  });

  it("resolves production exports ahead of development and browser", async () => {
    const reader = memoryReader({
      "/site/node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        exports: {
          ".": {
            development: "./dev.js",
            browser: "./browser.js",
            production: "./prod.js",
            default: "./default.js",
          },
        },
      }),
      "/site/node_modules/pkg/dev.js": "export default 'dev'",
      "/site/node_modules/pkg/browser.js": "export default 'browser'",
      "/site/node_modules/pkg/prod.js": "export default 'prod'",
      "/site/node_modules/pkg/default.js": "export default 'default'",
    });
    expect(await resolveAstroSpecifier(reader, "/site/src/pages/index.astro", "pkg", "/site")).toBe("/site/node_modules/pkg/prod.js");
    const browserOnly = memoryReader({
      "/site/node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        exports: { ".": { browser: "./browser.js", default: "./server.js" } },
      }),
      "/site/node_modules/pkg/browser.js": "export default 'browser'",
      "/site/node_modules/pkg/server.js": "export default 'server'",
    });
    expect(await resolveAstroSpecifier(browserOnly, "/site/src/pages/index.astro", "pkg", "/site")).toBe("/site/node_modules/pkg/server.js");
  });

  it("reuses the same Rolldown wasm buffer instead of copying it", async () => {
    const wasm = new Uint8Array([0, 97, 115, 109]).buffer;
    const graph = await collectWorkerModules(memoryReader({}), {
      root: "/site",
      entryName: "bundle.js",
      entrySource: `import wasmModule from "@rolldown/workerd/rolldown.wasm";\nexport default wasmModule;\n`,
      wasm: { "@rolldown/workerd/rolldown.wasm": wasm },
    });
    const mod = graph.modules["@rolldown/workerd/rolldown.wasm"];
    expect(mod && "wasm" in mod ? mod.wasm : null).toBe(wasm);
  });
});

describe("astro resolve", () => {
  it("follows package exports and self-references", async () => {
    const reader = memoryReader({
      "/site/node_modules/@asgrd/site/package.json": JSON.stringify({
        name: "@asgrd/site",
        exports: { ".": "./dist/astro/index.js", "./core": "./dist/core/index.js", "./components": "./components/index.ts" },
      }),
      "/site/node_modules/@asgrd/site/dist/astro/index.js": "export default {}",
      "/site/node_modules/@asgrd/site/dist/core/index.js": "export {}",
      "/site/node_modules/@asgrd/site/components/index.ts": "export {}",
      "/site/node_modules/astro/package.json": JSON.stringify({
        name: "astro",
        exports: { "./compiler-runtime": "./dist/runtime/compiler/index.js" },
        imports: { "#astro-internal/ambient-manifest": "./dist/core/manifest/ambient-source.js" },
      }),
      "/site/node_modules/astro/dist/runtime/compiler/index.js": "export {}",
      "/site/node_modules/astro/dist/core/manifest/ambient-source.js": "export {}",
    });
    expect(await resolveAstroSpecifier(reader, "/site/src/pages/index.astro", "@asgrd/site/core", "/site")).toBe(
      "/site/node_modules/@asgrd/site/dist/core/index.js",
    );
    expect(await resolveAstroSpecifier(reader, "/site/node_modules/@asgrd/site/dist/core/index.js", "@asgrd/site/core", "/site")).toBe(
      "/site/node_modules/@asgrd/site/dist/core/index.js",
    );
    expect(await resolveAstroSpecifier(reader, "/site/src/pages/index.astro", "astro/compiler-runtime", "/site")).toBe(
      "/site/node_modules/astro/dist/runtime/compiler/index.js",
    );
    expect(
      await resolveAstroSpecifier(reader, "/site/node_modules/astro/dist/runtime/compiler/index.js", "#astro-internal/ambient-manifest", "/site"),
    ).toBe("/site/node_modules/astro/dist/core/manifest/ambient-source.js");
  });
});

describe("astro image helpers", () => {
  it("hashes passthrough transforms the way Astro does", () => {
    expect(shorthash("astro")).toMatch(/^[0-9A-Za-z]+$/);
    const hash = hashTransform({ src: "/_astro/hero.abc.jpg" }, "astro/assets/services/noop", ["src"]);
    expect(hash.length).toBeGreaterThan(2);
  });

  it("reads JPEG dimensions", () => {
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x58, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);
    expect(jpegSize(jpeg)).toEqual({ width: 600, height: 400 });
  });

  it("reads GIF and SVG dimensions", () => {
    const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x00, 0x10, 0x00]);
    expect(imageSize(gif, "anim.gif")).toEqual({ width: 32, height: 16 });
    const svg = new TextEncoder().encode(`<svg width="40" height="20" viewBox="0 0 40 20"></svg>`);
    expect(imageSize(svg, "icon.svg")).toEqual({ width: 40, height: 20 });
    const nested = new TextEncoder().encode(`<svg viewBox="0 0 24 24" height="24"><path stroke-width="1.5"/></svg>`);
    expect(imageSize(nested, "icon.svg")).toEqual({ width: 24, height: 24 });
    const percent = new TextEncoder().encode(`<svg width="100%" height="100%" viewBox="0 0 16 8"></svg>`);
    expect(imageSize(percent, "icon.svg")).toEqual({ width: 16, height: 8 });
  });

  it("reads PNG dimensions", () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png[16] = 0;
    png[17] = 0;
    png[18] = 0;
    png[19] = 32;
    png[20] = 0;
    png[21] = 0;
    png[22] = 0;
    png[23] = 16;
    expect(imageSize(png, "logo.png")).toEqual({ width: 32, height: 16 });
  });
});

describe("astro wasm modules", () => {
  it("keeps the Rolldown wasm under its Worker Loader specifier", async () => {
    const wasm = new Uint8Array([0, 97, 115, 109]).buffer;
    const graph = await collectWorkerModules(memoryReader({}), {
      root: "/site",
      entryName: "bundle.js",
      entrySource: `import wasmModule from "@rolldown/workerd/rolldown.wasm";\nexport default wasmModule;\n`,
      wasm: { "@rolldown/workerd/rolldown.wasm": wasm },
    });
    expect(graph.modules["@rolldown/workerd/rolldown.wasm"]).toEqual({ wasm: expect.any(ArrayBuffer) });
    expect(graph.modules["bundle.js"]?.js).toContain("@rolldown/workerd/rolldown.wasm");
  });
});

describe("astro fallback logging", () => {
  it("logs the reason for each fallback category", async () => {
    const fs = workspaceFs();
    const calls: string[] = [];
    const logs: string[] = [];
    const spy = console.error;
    console.error = (message?: unknown) => {
      logs.push(String(message ?? ""));
    };
    try {
      await astroCommand(["dev"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(logs.at(-1)).toBe('astro: falling back to container: unsupported command "dev"');

      resetAstroHandlerForTests();
      setAstroEnabled(false);
      await astroCommand(["build"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(logs.at(-1)).toBe("astro: falling back to container: astro worker builds are disabled");
      resetAstroHandlerForTests();

      const reasons = [
        'config key "base" in astro.config.mjs',
        "spread, shorthand, or computed key in astro.config.mjs",
        "non-Astro page src/pages/sitemap.xml.ts",
        "CSS import in src/pages/index.astro",
        "could not read image size for /site/src/logo.png",
        "compiler worker failed: compile exploded",
        "render worker failed for /workspace/src/pages/index.astro: boom",
      ];
      for (const reason of reasons) {
        const result = await astroCommand(["build"], { fs, cwd: "/workspace", env: {} }, {
          ...deps(calls),
          env: {
            PACKAGES: memoryBucket(),
            MJOLNIR: {
              ...binding(calls),
              runAstro: async () => ({ stdout: "", stderr: "", exitCode: 0, fallback: reason }),
            },
          },
        });
        expect(logs.at(-1)).toBe(`astro: falling back to container: ${reason}`);
        expect(result.stderr).toContain(`astro: falling back to container: ${reason}`);
      }
    } finally {
      console.error = spy;
      resetAstroHandlerForTests();
    }
  });
});

describe("astro re-review fixes", () => {
  it("falls back when the config spreads another object", () => {
    expect(
      unsupportedAstroConfig(
        `export default defineConfig({ ...shared, integrations: [asgardSite()] });\n`,
        "astro.config.mjs",
      ),
    ).toBe("spread, shorthand, or computed key in astro.config.mjs");
  });

  it("falls back when a quoted config key is outside the allow-list", () => {
    expect(
      unsupportedAstroConfig(
        `export default defineConfig({ "outDir": "build", integrations: [asgardSite()] });\n`,
        "astro.config.mjs",
      ),
    ).toBe('config key "outDir" in astro.config.mjs');
    expect(
      unsupportedAstroConfig(
        `export default defineConfig({ 'base': "/docs", integrations: [asgardSite()] });\n`,
        "astro.config.mjs",
      ),
    ).toBe('config key "base" in astro.config.mjs');
    expect(
      unsupportedAstroConfig(
        `export default defineConfig({ "integrations": [asgardSite()] });\n`,
        "astro.config.mjs",
      ),
    ).toBeNull();
  });

  it("reads SVG size from the root tag, not a child stroke-width", () => {
    const nested = new TextEncoder().encode(`<svg viewBox="0 0 24 24" height="24"><path stroke-width="1.5"/></svg>`);
    expect(imageSize(nested, "icon.svg")).toEqual({ width: 24, height: 24 });
  });

  it("prefers the default export over the browser export", async () => {
    const reader = memoryReader({
      "/site/node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        exports: { ".": { browser: "./browser.js", default: "./server.js" } },
      }),
      "/site/node_modules/pkg/browser.js": "export default 'browser'",
      "/site/node_modules/pkg/server.js": "export default 'server'",
    });
    expect(await resolveAstroSpecifier(reader, "/site/src/pages/index.astro", "pkg", "/site")).toBe("/site/node_modules/pkg/server.js");
  });
});

describe("astro command fallback", () => {
  it("sends astro dev and disabled builds to the container", async () => {
    const fs = workspaceFs();
    const calls: string[] = [];
    await astroCommand(["dev"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls).toEqual(["container:'astro' 'dev'"]);

    resetAstroHandlerForTests();
    setAstroEnabled(false);
    await astroCommand(["build"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls.at(-1)).toBe("container:'astro' 'build'");
    resetAstroHandlerForTests();
  });

  it("runs astro build on the worker when the host handler is present", async () => {
    const fs = workspaceFs();
    const calls: string[] = [];
    const result = await astroCommand(["build"], { fs, cwd: "/workspace", env: {} }, {
      ...deps(calls),
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding(calls),
          runAstro: async () => ({ stdout: "worker\n", stderr: "", exitCode: 0 }),
        },
      },
    });
    expect(calls).toEqual([]);
    expect(result.stdout).toBe("worker\n");
  });

  it("lets npx astro build hit the registered handler", async () => {
    resetWorkerCliHandlers();
    resetAstroHandlerForTests();
    ensureAstroHandler();
    const fs = workspaceFs({
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [
          {
            dir: "/workspace",
            entries: [{ path: "node_modules/astro", bins: { astro: "astro.js" }, name: "astro", version: "7.4.5" }],
          },
        ],
      }),
      "/workspace/node_modules/astro/astro.js": "#!/usr/bin/env node\n",
    });
    const calls: string[] = [];
    const result = await npxCommand(["astro", "build"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding(calls),
          runAstro: async () => ({ stdout: "npx-worker\n", stderr: "", exitCode: 0 }),
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    resetWorkerCliHandlers();
    resetAstroHandlerForTests();
    expect(result.stdout).toBe("npx-worker\n");
    expect(calls).toEqual([]);
  });

  it("lets npm run build invoke astro through the handler", async () => {
    resetWorkerCliHandlers();
    resetAstroHandlerForTests();
    ensureAstroHandler();
    const fs = workspaceFs({
      "/workspace/package.json": JSON.stringify({ name: "site", scripts: { build: "astro build" } }),
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [
          {
            dir: "/workspace",
            entries: [{ path: "node_modules/astro", bins: { astro: "astro.js" }, name: "astro", version: "7.4.5" }],
          },
        ],
      }),
      "/workspace/node_modules/astro/astro.js": "#!/usr/bin/env node\n",
    });
    const calls: string[] = [];
    const result = await npmCommand(["run", "build"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding(calls),
          runAstro: async () => ({ stdout: "npm-worker\n", stderr: "", exitCode: 0 }),
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    resetWorkerCliHandlers();
    resetAstroHandlerForTests();
    expect(result.stdout).toBe("npm-worker\n");
    expect(calls).toEqual([]);
  });
});

describe("astro assemble options", () => {
  it("drops astro from the worker when astro is false", () => {
    const plan = assembleMjolnir(assembleOptions({ astro: false }), assembleModules);
    expect(plan.workerCommands.has("astro")).toBe(false);
    expect(plan.workerCommands.has("npm")).toBe(true);
    expect(plan.astro.enabled).toBe(false);
  });
});

const assemblePackages: PackageBucket = {
  get: async () => null,
  put: async () => undefined,
  head: async () => null,
};

const assembleModules: DefaultShellModules = {
  curl: { "feature-curl.js": { js: "export const curl = true;" } },
  jq: { "feature-jq.js": { js: "export const jq = true;" } },
  python: { "feature-python.js": { js: "export const python = true;" } },
  core: {
    "shell.js": {
      js: "export class ShellWorker { extraCommands() { return []; } }\nthis.extraCommands(ws);\n",
    },
  },
};

function assembleOptions(overrides: Record<string, unknown> = {}) {
  return {
    storage: {
      get: async () => undefined,
      put: async () => undefined,
      delete: async () => false,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
    ctx: {},
    loader: {},
    host: { binding: "MjolnirAgent", id: "id-1", name: "one" },
    container: () => ({
      getWorkspaceContainer: async () => ({
        status: async () => ({ running: false }),
        setInactivityTimeout: async () => {},
      }),
    }),
    getWorkspace: async () => ({}),
    gh: { wasmURL: "https://example.invalid/gh.wasm" },
    packages: assemblePackages,
    ...overrides,
  } as Parameters<typeof assembleMjolnir>[0];
}

function workspaceFs(extra: Record<string, string> = {}) {
  return new InMemoryFs({
    "/workspace/package.json": JSON.stringify({ name: "site" }),
    ...extra,
  });
}

function deps(calls: string[]) {
  return {
    env: { PACKAGES: memoryBucket(), MJOLNIR: binding(calls) },
    registry: "https://registry.npmjs.org",
    runnerSource: "",
    workerCommands: new Set<string>(),
  };
}

function binding(calls: string[]): MjolnirNodeBinding {
  return {
    decide: async () => ({ target: "worker", reason: "worker", unsupported: [] }),
    exec: async (command, options) => {
      calls.push(`${options.backend}:${command}`);
      return { stdout: "container\n", stderr: "", exitCode: 0 };
    },
    runNode: async () => {
      throw new Error("node should not start");
    },
    setManifest: async () => undefined,
  };
}
