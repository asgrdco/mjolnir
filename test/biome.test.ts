import { describe, expect, it, vi } from "vitest";

import { resetWorkerCliHandlers } from "../src/node/cli-handlers.js";
import {
  BIOME_REV_KEY,
  biomeRevScopeKey,
  detectChangedBiomeFiles,
  seedBiomeCursor,
  writeBiomeRev,
} from "../src/node/biome-changed.js";
import { BIOME_SNAPSHOT_BYTES } from "../src/node/limits.js";
import { createLiveFs } from "../src/node/live-fs.js";
import { memoryVfs } from "./biome-vfs.js";
import { parseBiomeArgs, unsupportedBiomeReason } from "../src/node/biome-cli.js";
import { biomeCommand, ensureBiomeHandler, findWasmBundler, resetBiomeHandlerForTests } from "../src/node/biome-command.js";
import { DEFAULT_BIOME_GLOBS, matchGlob } from "../src/node/biome-glob.js";
import { runBiomeJob } from "../src/node/biome-job.js";
import { preloadBiomeSnapshot } from "../src/node/biome-preload.js";
import { runBiomeCommand } from "../src/node/biome-runtime.js";
import { npmCommand, npxCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import { createReader } from "../src/node/reader.js";
import { memoryBucket } from "./memory-bucket.js";
import { instantiateBiome, workspaceWithBiome, workspaceWithR2Biome } from "./biome-fs.js";

const WASM = "/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm";

async function runProject(
  args: string[],
  extra: Record<string, string> = {},
  options: {
    changedOnly?: boolean;
    globs?: string[];
    cwd?: string;
    vfs?: import("../src/node/biome-changed.js").VfsQuery;
    revStore?: import("../src/node/biome-changed.js").BiomeRevStore;
  } = {},
) {
  const { fs, bridge, install } = await workspaceWithBiome(extra);
  const { api, memoryBytes } = await instantiateBiome(install);
  const started = Date.now();
  const result = await runBiomeJob(
    bridge,
    {
      wasmPath: WASM,
      gluePath: "/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.js",
      version: "2.6.12",
      args,
      cwd: options.cwd ?? "/workspace",
      globs: options.globs ?? [...DEFAULT_BIOME_GLOBS],
      changedOnly: options.changedOnly ?? false,
      vfs: options.vfs,
      revStore: options.revStore,
    },
    async (payload) => {
      const files = payload.files.map((file) => ({
        path: file.path,
        content: Buffer.from(file.dataBase64, "base64").toString("utf8"),
      }));
      return runBiomeCommand(
        api,
        {
          command: payload.command as "format",
          write: payload.write,
          unsafe: payload.unsafe,
          cwd: payload.cwd,
          version: payload.version,
          files,
          targets: payload.targets,
          configuration: payload.configuration,
          configPath: payload.configPath,
        },
        memoryBytes,
      );
    },
  );
  return { fs, bridge, result, elapsedMs: Date.now() - started, memoryBytes };
}

describe("biome globs and CLI parsing", () => {
  it("matches the default Biome globs and ignores unrelated files", () => {
    expect(matchGlob("src/index.ts", DEFAULT_BIOME_GLOBS[0]!)).toBe(true);
    expect(matchGlob("src/app.tsx", DEFAULT_BIOME_GLOBS[0]!)).toBe(true);
    expect(matchGlob("readme.md", DEFAULT_BIOME_GLOBS[0]!)).toBe(false);
    expect(matchGlob("src/index.ts", "**/*.ts")).toBe(true);
  });

  it("flags watch, VCS, and daemon modes", () => {
    expect(unsupportedBiomeReason(["check", "--watch"])).toBe("--watch");
    expect(unsupportedBiomeReason(["ci", "--changed"])).toBe("--changed");
    expect(unsupportedBiomeReason(["check", "--staged"])).toBe("--staged");
    expect(unsupportedBiomeReason(["check", "--since", "main"])).toBe("--since");
    expect(unsupportedBiomeReason(["start"])).toBe("start");
    expect(unsupportedBiomeReason(["lsp-proxy"])).toBe("lsp-proxy");
    expect(unsupportedBiomeReason(["migrate"])).toBe("migrate");
    expect(parseBiomeArgs(["format", "--write", "src/index.ts"]).write).toBe(true);
    expect(parseBiomeArgs(["check", "--unsafe"]).unsafe).toBe(true);
  });
});

describe("changed-file glob detection", () => {
  it("seeds the cursor on an empty workspace so later writes are the only targets", async () => {
    const { fs, bridge: live } = await workspaceWithBiome({});
    const vfs = memoryVfs();
    expect(await vfs.store.get(BIOME_REV_KEY)).toBeUndefined();
    const seeded = await seedBiomeCursor(vfs.db, vfs.store);
    expect(seeded).toBe(vfs.rev());
    expect(await vfs.store.get(BIOME_REV_KEY)).toBe(vfs.rev());

    await fs.mkdir("/workspace/src", { recursive: true });
    await fs.writeFile("/workspace/biome.json", JSON.stringify({ formatter: { enabled: true } }));
    await fs.writeFile("/workspace/src/keep.ts", "export const keep = 1;\n");
    await fs.writeFile("/workspace/src/edit.ts", "export const edit = 1;\n");
    await fs.writeFile("/workspace/notes.md", "# notes\n");
    vfs.writeFile("/workspace/biome.json");
    vfs.writeFile("/workspace/src/keep.ts");
    vfs.writeFile("/workspace/src/edit.ts");
    vfs.writeFile("/workspace/notes.md");

    const snapshot = await preloadBiomeSnapshot(live, {
      cwd: "/workspace",
      args: ["check"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: true,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(snapshot.targets).toEqual(["/workspace/biome.json", "/workspace/src/edit.ts", "/workspace/src/keep.ts"]);
    expect(snapshot.loadedPaths.sort()).toEqual(["/workspace/biome.json", "/workspace/src/edit.ts", "/workspace/src/keep.ts"]);
    expect(snapshot.loadedPaths).toHaveLength(3);
    expect(snapshot.loadedPaths).not.toContain("/workspace/notes.md");
  }, 30000);

  it("leaves a missing cursor unset when the workspace already has files", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/src/keep.ts": "export const keep = 1;\n",
      "/workspace/src/edit.ts": "export const edit = 1;\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/src/keep.ts");
    vfs.writeFile("/workspace/src/edit.ts");
    expect(await seedBiomeCursor(vfs.db, vfs.store)).toBeNull();
    expect(await vfs.store.get(BIOME_REV_KEY)).toBeUndefined();
    const detected = await detectChangedBiomeFiles(live, {
      cwd: "/workspace",
      globs: DEFAULT_BIOME_GLOBS,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(detected.changed).toEqual([
      "/workspace/package.json",
      "/workspace/src/edit.ts",
      "/workspace/src/keep.ts",
    ]);
  }, 30000);

  it("loads only files whose vfs rev is newer than the cursor", async () => {
    const { fs, bridge: live } = await workspaceWithBiome({
      "/workspace/biome.json": JSON.stringify({ formatter: { enabled: true } }),
      "/workspace/src/keep.ts": "export const keep = 1;\n",
      "/workspace/src/edit.ts": "export const edit = 1;\n",
      "/workspace/notes.md": "# notes\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/biome.json");
    vfs.writeFile("/workspace/src/keep.ts");
    vfs.writeFile("/workspace/src/edit.ts");
    vfs.writeFile("/workspace/notes.md");

    const first = await detectChangedBiomeFiles(live, {
      cwd: "/workspace",
      globs: DEFAULT_BIOME_GLOBS,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(first.changed).toEqual(expect.arrayContaining(["/workspace/src/keep.ts", "/workspace/src/edit.ts", "/workspace/biome.json"]));
    expect(first.changed).not.toContain("/workspace/notes.md");
    await writeBiomeRev(vfs.store, first.nextRev ?? vfs.rev());

    await fs.writeFile("/workspace/src/edit.ts", "export const edit = 2;\n");
    vfs.writeFile("/workspace/src/edit.ts");
    const snapshot = await preloadBiomeSnapshot(live, {
      cwd: "/workspace",
      args: ["check"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: true,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(snapshot.targets).toEqual(["/workspace/src/edit.ts"]);
    expect(snapshot.loadedPaths.sort()).toEqual(["/workspace/biome.json", "/workspace/src/edit.ts"]);
    expect(snapshot.loadedPaths).toHaveLength(2);
    expect(snapshot.loadedPaths).not.toContain("/workspace/src/keep.ts");
    expect(snapshot.loadedPaths).not.toContain("/workspace/notes.md");
  }, 30000);

  it("loads only explicit file paths plus biome.json, and only files under a directory argument", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/biome.json": JSON.stringify({
        formatter: { enabled: true },
        extends: ["./biome.shared.json"],
      }),
      "/workspace/biome.shared.json": JSON.stringify({ formatter: { indentStyle: "space" } }),
      "/workspace/src/keep.ts": "export const keep = 1;\n",
      "/workspace/src/edit.ts": "export const edit = 1;\n",
      "/workspace/lib/other.ts": "export const other = 1;\n",
      "/workspace/notes.md": "# notes\n",
    });

    const explicit = await preloadBiomeSnapshot(live, {
      cwd: "/workspace",
      args: ["check", "src/edit.ts"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: true,
    });
    expect(explicit.targets).toEqual(["/workspace/src/edit.ts"]);
    expect(explicit.loadedPaths.sort()).toEqual([
      "/workspace/biome.json",
      "/workspace/biome.shared.json",
      "/workspace/src/edit.ts",
    ]);
    expect(explicit.loadedPaths).toHaveLength(3);
    expect(explicit.loadedPaths).not.toContain("/workspace/src/keep.ts");
    expect(explicit.loadedPaths).not.toContain("/workspace/lib/other.ts");

    const directory = await preloadBiomeSnapshot(live, {
      cwd: "/workspace",
      args: ["check", "src"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: true,
    });
    expect(directory.targets).toEqual(["/workspace/src/edit.ts", "/workspace/src/keep.ts"]);
    expect(directory.loadedPaths.sort()).toEqual([
      "/workspace/biome.json",
      "/workspace/biome.shared.json",
      "/workspace/src/edit.ts",
      "/workspace/src/keep.ts",
    ]);
    expect(directory.loadedPaths).not.toContain("/workspace/lib/other.ts");
    expect(directory.loadedPaths).not.toContain("/workspace/notes.md");
  }, 30000);

  it("drops deleted paths from vfs_changes and follows a rename", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/src/keep.ts": "export const keep = 1;\n",
      "/workspace/src/gone.ts": "export const gone = 1;\n",
      "/workspace/src/old.ts": "export const renamed = 1;\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/src/keep.ts");
    vfs.writeFile("/workspace/src/gone.ts");
    vfs.writeFile("/workspace/src/old.ts");
    await writeBiomeRev(vfs.store, vfs.rev());

    vfs.deleteFile("/workspace/src/gone.ts");
    vfs.rename("/workspace/src/old.ts", "/workspace/src/new.ts");
    const detected = await detectChangedBiomeFiles(live, {
      cwd: "/workspace",
      globs: DEFAULT_BIOME_GLOBS,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(detected.changed).toEqual(["/workspace/src/new.ts"]);
    expect(detected.changed).not.toContain("/workspace/src/gone.ts");
    expect(detected.changed).not.toContain("/workspace/src/old.ts");
    expect(detected.changed).not.toContain("/workspace/src/keep.ts");
  }, 30000);

  it("keeps a path that was deleted and created again", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/src/a.ts": "export const a = 1;\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/src/a.ts");
    await writeBiomeRev(vfs.store, vfs.rev());
    vfs.deleteFile("/workspace/src/a.ts");
    vfs.writeFile("/workspace/src/a.ts");
    const detected = await detectChangedBiomeFiles(live, {
      cwd: "/workspace",
      globs: DEFAULT_BIOME_GLOBS,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(detected.changed).toEqual(["/workspace/src/a.ts"]);
  }, 30000);

  it("does not reuse a cursor recorded for a different glob set", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/src/a.ts": "export const a = 1;\n",
      "/workspace/src/a.js": "export const a = 1;\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/src/a.ts");
    vfs.writeFile("/workspace/src/a.js");
    await writeBiomeRev(vfs.store, 0);
    vfs.writeFile("/workspace/src/a.ts");
    vfs.writeFile("/workspace/src/a.js");
    await writeBiomeRev(vfs.store, vfs.rev(), { cwd: "/workspace", globs: ["**/*.ts"] });
    const js = await detectChangedBiomeFiles(live, {
      cwd: "/workspace",
      globs: ["**/*.js"],
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(js.changed).toEqual(["/workspace/src/a.js"]);
    expect(js.changed).not.toContain("/workspace/src/a.ts");
  }, 30000);

  it("does not advance another cwd's cursor", async () => {
    const { bridge: live } = await workspaceWithBiome({
      "/workspace/pkg-a/x.ts": "export const x = 1;\n",
      "/workspace/pkg-b/y.ts": "export const y = 1;\n",
    });
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/pkg-a/x.ts");
    vfs.writeFile("/workspace/pkg-b/y.ts");
    await writeBiomeRev(vfs.store, 0);
    vfs.writeFile("/workspace/pkg-a/x.ts");
    vfs.writeFile("/workspace/pkg-b/y.ts");
    await writeBiomeRev(vfs.store, vfs.rev(), { cwd: "/workspace/pkg-a", globs: DEFAULT_BIOME_GLOBS });
    const pkgB = await detectChangedBiomeFiles(live, {
      cwd: "/workspace/pkg-b",
      globs: DEFAULT_BIOME_GLOBS,
      vfs: vfs.db,
      revStore: vfs.store,
    });
    expect(pkgB.changed).toEqual(["/workspace/pkg-b/y.ts"]);
    expect(await vfs.store.get(biomeRevScopeKey({ cwd: "/workspace/pkg-a", globs: DEFAULT_BIOME_GLOBS }))).toBe(vfs.rev());
  }, 30000);
});

describe("Biome 2.6.12 on the worker fs", () => {
  it("prints --version without loading a snapshot of the workspace", async () => {
    const { result } = await runProject(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Version: 2.6.12");
    expect(result.wasmBytes).toBe(0);
  });

  it("formats with biome.json and writes files back", async () => {
    const { fs, result } = await runProject(["format", "--write", "src/index.ts"], {
      "/workspace/biome.json": JSON.stringify({
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2, lineWidth: 80 },
        javascript: { formatter: { quoteStyle: "single", semicolons: "asNeeded" } },
      }),
      "/workspace/src/index.ts": 'const value = "hi"\n',
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("const value = 'hi'\n");
  }, 30000);

  it("reports lint errors and a non-zero exit code", async () => {
    const { result } = await runProject(["lint", "src/index.ts"], {
      "/workspace/biome.json": JSON.stringify({
        linter: { enabled: true, rules: { preset: "recommended" } },
      }),
      "/workspace/src/index.ts": "debugger;\n",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("noDebugger");
  }, 30000);

  it("creates biome.json with init", async () => {
    const { fs, result } = await runProject(["init"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await fs.readFile("/workspace/biome.json")).toContain("formatter");
  });

  it("keeps a failed check visible on the next path-less run", async () => {
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/biome.json");
    vfs.writeFile("/workspace/src/a.ts");
    await writeBiomeRev(vfs.store, 0);
    const extra = {
      "/workspace/biome.json": JSON.stringify({ linter: { enabled: true, rules: { preset: "recommended" } } }),
      "/workspace/src/a.ts": "debugger;\n",
    };
    const first = await runProject(["lint"], extra, { changedOnly: true, vfs: vfs.db, revStore: vfs.store });
    expect(first.result.exitCode).toBe(1);
    expect(first.result.loadedPaths).toContain("/workspace/src/a.ts");
    expect(await vfs.store.get(biomeRevScopeKey({ cwd: "/workspace", globs: DEFAULT_BIOME_GLOBS }))).toBeUndefined();
    const second = await runProject(["lint"], extra, { changedOnly: true, vfs: vfs.db, revStore: vfs.store });
    expect(second.result.exitCode).toBe(1);
    expect(second.result.loadedPaths).toContain("/workspace/src/a.ts");
    expect(second.result.stderr).toContain("noDebugger");
  }, 30000);

  it("advances the scoped cursor after a successful path-less run", async () => {
    const vfs = memoryVfs();
    vfs.writeFile("/workspace/biome.json");
    vfs.writeFile("/workspace/src/a.ts");
    await writeBiomeRev(vfs.store, 0);
    const extra = {
      "/workspace/biome.json": `${JSON.stringify(
        {
          formatter: { enabled: true },
          linter: { enabled: true, rules: { preset: "recommended" } },
        },
        null,
        2,
      )}\n`,
      "/workspace/src/a.ts": "export const a = 1;\n",
    };
    const first = await runProject(["lint"], extra, { changedOnly: true, vfs: vfs.db, revStore: vfs.store });
    expect(first.result.exitCode, first.result.stderr + first.result.stdout).toBe(0);
    expect(await vfs.store.get(biomeRevScopeKey({ cwd: "/workspace", globs: DEFAULT_BIOME_GLOBS }))).toBe(vfs.rev());
    const second = await runProject(["lint"], extra, { changedOnly: true, vfs: vfs.db, revStore: vfs.store });
    expect(second.result.exitCode, second.result.stderr + second.result.stdout).toBe(0);
    expect(second.result.loadedPaths).not.toContain("/workspace/src/a.ts");
    expect(second.result.stdout).toContain("Checked 0 files");
  }, 30000);

  it("merges relative extends before formatting", async () => {
    const { fs, result } = await runProject(["format", "--write", "src/index.ts"], {
      "/workspace/biome.json": JSON.stringify({ extends: ["./base.json"] }),
      "/workspace/base.json": JSON.stringify({ formatter: { enabled: true, indentStyle: "space", indentWidth: 2 } }),
      "/workspace/src/index.ts": "function f() {\nreturn 1\n}\n",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("function f() {\n  return 1;\n}\n");
  }, 30000);

  it("rejects a missing path and a broken biome.json", async () => {
    const missing = await runProject(["check", "srcc"], {
      "/workspace/src/index.ts": "export const value = 1;\n",
    });
    expect(missing.result.exitCode).toBe(1);
    expect(missing.result.stderr).toContain("srcc");

    const broken = await runProject(["format", "--write", "."], {
      "/workspace/biome.json": "{",
      "/workspace/src/index.ts": "const value = 1\n",
    });
    expect(broken.result.exitCode).toBe(1);
    expect(broken.result.stderr).toContain("biome.json");
    expect(await broken.fs.readFile("/workspace/src/index.ts")).toBe("const value = 1\n");
  }, 30000);

  it("reports a syntax error and still checks the other files", async () => {
    const { result } = await runProject(["check", "src"], {
      "/workspace/biome.json": JSON.stringify({
        formatter: { enabled: true },
        linter: { enabled: true, rules: { preset: "recommended" } },
      }),
      "/workspace/src/bad.ts": "function f( {\n",
      "/workspace/src/good.ts": "debugger;\n",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("bad.ts");
    expect(result.stderr).toContain("noDebugger");
    expect(result.stderr).not.toContain("is not valid JSON");
  }, 30000);

  it("only lints when the formatter is disabled", async () => {
    const source = "function f() {\nreturn 1\n}\n";
    const { fs, result } = await runProject(["check", "src/index.ts"], {
      "/workspace/biome.json": JSON.stringify({
        formatter: { enabled: false },
        linter: { enabled: true, rules: { preset: "recommended" } },
      }),
      "/workspace/src/index.ts": source,
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).not.toContain("File content differs from formatting output");
    expect(await fs.readFile("/workspace/src/index.ts")).toBe(source);
  }, 30000);

  it("does not count a gitignored file toward the snapshot cap", async () => {
    const ignored = `${"x".repeat(BIOME_SNAPSHOT_BYTES)}\n`;
    const { result } = await runProject(["lint", "."], {
      "/workspace/biome.json": JSON.stringify({
        vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
        linter: { enabled: true, rules: { preset: "recommended" } },
      }),
      "/workspace/.gitignore": "dist\n",
      "/workspace/src/index.ts": "export const value = 1;\n",
      "/workspace/dist/bundle.js": ignored,
    });
    expect(result.fallback).toBeUndefined();
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.loadedPaths).not.toContain("/workspace/dist/bundle.js");
  }, 30000);

  it("matches files.includes relative to the config directory, not cwd", async () => {
    const { bridge } = await workspaceWithBiome({
      "/workspace/repo/biome.json": JSON.stringify({
        files: { includes: ["packages/**/src/**"] },
        formatter: { enabled: true },
      }),
      "/workspace/repo/packages/web/src/x.ts": "export const x = 1;\n",
      "/workspace/repo/packages/web/other.ts": "export const other = 1;\n",
    });
    const snapshot = await preloadBiomeSnapshot(bridge, {
      cwd: "/workspace/repo/packages/web",
      args: ["check"],
      globs: DEFAULT_BIOME_GLOBS,
      changedOnly: false,
    });
    expect(snapshot.targets).toContain("/workspace/repo/packages/web/src/x.ts");
    expect(snapshot.targets).not.toContain("/workspace/repo/packages/web/other.ts");
    expect(snapshot.loadedPaths).toContain("/workspace/repo/packages/web/src/x.ts");
  }, 30000);

  it("does not rewrite files excluded by files.includes", async () => {
    const { fs, result } = await runProject(["check", "--write", "."], {
      "/workspace/biome.json": JSON.stringify({
        files: { includes: ["src/**"] },
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
      }),
      "/workspace/src/index.ts": "function f() {\nreturn 1\n}\n",
      "/workspace/dist/bundle.js": "function f() {\nreturn 1\n}\n",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("function f() {\n  return 1;\n}\n");
    expect(await fs.readFile("/workspace/dist/bundle.js")).toBe("function f() {\nreturn 1\n}\n");
  }, 30000);

  it("does not rewrite protected package-lock.json", async () => {
    const lock = '{\n  "name": "app"\n}\n';
    const { fs, result } = await runProject(["check", "--write", "."], {
      "/workspace/biome.json": JSON.stringify({
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
      }),
      "/workspace/package-lock.json": lock,
      "/workspace/src/index.ts": "export const value = 1;\n",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/package-lock.json")).toBe(lock);
  }, 30000);

  it("does not rewrite a file ignored by .gitignore", async () => {
    const ignored = "function f() {\nreturn 1\n}\n";
    const { fs, result } = await runProject(["check", "--write", "."], {
      "/workspace/biome.json": JSON.stringify({
        vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
      }),
      "/workspace/.gitignore": "dist\n",
      "/workspace/src/index.ts": "function f() {\nreturn 1\n}\n",
      "/workspace/dist/bundle.js": ignored,
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("function f() {\n  return 1;\n}\n");
    expect(await fs.readFile("/workspace/dist/bundle.js")).toBe(ignored);
  }, 30000);

  it("falls back when the snapshot is over the worker byte cap", async () => {
    const big = `${"x".repeat(BIOME_SNAPSHOT_BYTES)}\n`;
    const { result } = await runProject(["check", "src/big.ts"], {
      "/workspace/src/big.ts": big,
    });
    expect(result.fallback).toContain("snapshot");
  }, 30000);

  it("clears a safe lint fix before reporting diagnostics", async () => {
    const { fs, result } = await runProject(["lint", "--write", "src/index.ts"], {
      "/workspace/biome.json": JSON.stringify({
        linter: { enabled: true, rules: { preset: "recommended" } },
      }),
      "/workspace/src/index.ts": "let value = 1;\nconsole.log(value);\n",
    });
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("const value = 1;\nconsole.log(value);\n");
    expect(result.stderr).not.toContain("useConst");
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  }, 30000);
});

describe("biome fallback and entry points", () => {
  it("logs the reason when biome is disabled", async () => {
    const { fs } = await workspaceWithBiome();
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await biomeCommand(["check"], { fs, cwd: "/workspace", env: {} }, { ...deps(calls), biome: false });
      expect(calls[0]).toMatch(/^container:/);
      expect(result.stdout).toBe("container\n");
      expect(warn).toHaveBeenCalledWith("mjolnir: biome falling back to the container: biome is disabled");
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back when wasm-bundler is missing", async () => {
    const { fs } = await workspaceWithBiome();
    await fs.rm("/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm");
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await biomeCommand(["check"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(calls[0]).toMatch(/^container:/);
      expect(result.stdout).toBe("container\n");
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: @biomejs/wasm-bundler is not installed",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("logs the reason when the worker Biome runner is unavailable", async () => {
    const { fs } = await workspaceWithBiome();
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await biomeCommand(["check"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(calls[0]).toMatch(/^container:/);
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: worker Biome runner is unavailable",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to the container when the host reports an oversized snapshot", async () => {
    const { fs } = await workspaceWithBiome({
      "/workspace/src/index.ts": "export const value = 1;\n",
    });
    const calls: string[] = [];
    const binding: MjolnirNodeBinding = {
      ...baseBinding(calls),
      runBiome: async () => ({
        stdout: "",
        stderr: "biome: snapshot is too big\n",
        exitCode: 1,
        fallback: "biome: snapshot is too big",
      }),
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await biomeCommand(
        ["check"],
        { fs, cwd: "/workspace", env: {} },
        {
          env: { PACKAGES: memoryBucket(), MJOLNIR: binding },
          registry: "https://registry.npmjs.org",
          runnerSource: "",
          workerCommands: new Set<string>(),
        },
      );
      expect(calls[0]).toMatch(/^container:/);
      expect(result.stdout).toBe("container\n");
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: biome: snapshot is too big",
      );
    } finally {
      warn.mockRestore();
    }
  }, 30000);

  it("falls back for --watch without starting Biome", async () => {
    const { fs } = await workspaceWithBiome();
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await biomeCommand(["check", "--watch"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(calls).toEqual(["container:'biome' 'check' '--watch'"]);
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: unsupported flag or subcommand --watch",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("logs the reason when an unsupported subcommand falls back", async () => {
    const { fs } = await workspaceWithBiome();
    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await biomeCommand(["migrate"], { fs, cwd: "/workspace", env: {} }, deps(calls));
      expect(calls[0]).toMatch(/^container:/);
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: unsupported flag or subcommand migrate",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back and logs when the host cannot read the wasm", async () => {
    const { fs, bridge } = await workspaceWithBiome({
      "/workspace/src/index.ts": "export const value = 1;\n",
    });
    const result = await runBiomeJob(
      bridge,
      {
        wasmPath: "/workspace/missing.wasm",
        gluePath: "/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.js",
        version: "2.6.12",
        args: ["check", "src/index.ts"],
        cwd: "/workspace",
        globs: [...DEFAULT_BIOME_GLOBS],
        changedOnly: false,
      },
      async () => {
        throw new Error("worker should not start");
      },
    );
    expect(result.fallback).toBe("cannot read /workspace/missing.wasm");

    const calls: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const binding: MjolnirNodeBinding = {
        ...baseBinding(calls),
        runBiome: async () => ({
          stdout: "",
          stderr: "biome: cannot read wasm\n",
          exitCode: 1,
          fallback: "cannot read /workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm",
        }),
      };
      await biomeCommand(
        ["check"],
        { fs, cwd: "/workspace", env: {} },
        {
          env: { PACKAGES: memoryBucket(), MJOLNIR: binding },
          registry: "https://registry.npmjs.org",
          runnerSource: "",
          workerCommands: new Set<string>(),
        },
      );
      expect(calls[0]).toMatch(/^container:/);
      expect(warn).toHaveBeenCalledWith(
        "mjolnir: biome falling back to the container: cannot read /workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm",
      );
    } finally {
      warn.mockRestore();
    }
  }, 30000);

  it("lets npx biome and npm run hit the handler", async () => {
    resetWorkerCliHandlers();
    resetBiomeHandlerForTests();
    ensureBiomeHandler();
    const { fs, bridge, install } = await workspaceWithBiome({
      "/workspace/package.json": JSON.stringify({ name: "app", scripts: { lint: "biome --version" } }),
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [
          {
            dir: "/workspace",
            entries: [{ path: "node_modules/@biomejs/biome", bins: { biome: "bin/biome" }, name: "@biomejs/biome", version: "2.6.12" }],
          },
        ],
      }),
      "/workspace/src/index.ts": "const unused = 1;\n",
    });
    const { api, memoryBytes } = await instantiateBiome(install);
    const binding: MjolnirNodeBinding = {
      ...baseBinding([]),
      runBiome: async (request) =>
        runBiomeJob(request.bridge as typeof bridge, request, async (payload) => {
          const files = payload.files.map((file) => ({
            path: file.path,
            content: Buffer.from(file.dataBase64, "base64").toString("utf8"),
          }));
          return runBiomeCommand(
            api,
            {
              command: payload.command as "format",
              write: payload.write,
              unsafe: payload.unsafe,
              cwd: payload.cwd,
              version: payload.version,
              files,
              targets: payload.targets,
              configuration: payload.configuration,
              configPath: payload.configPath,
            },
            memoryBytes,
          );
        }),
    };
    const nodeDeps = {
      env: { PACKAGES: memoryBucket(), MJOLNIR: binding },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set<string>(),
    };
    const version = await npxCommand(["biome", "--version"], { fs, cwd: "/workspace", env: {} }, nodeDeps);
    expect(version.stdout).toContain("Version: 2.6.12");
    const script = await npmCommand(["run", "lint"], { fs, cwd: "/workspace", env: {} }, nodeDeps);
    expect(script.stdout).toContain("Version: 2.6.12");
    resetWorkerCliHandlers();
    resetBiomeHandlerForTests();
  }, 30000);

  it("reads wasm-bundler from an R2 mount that is not in ctx.fs", async () => {
    const { fs, bridge, bucket, manifest, install } = await workspaceWithR2Biome({
      "/workspace/biome.json": JSON.stringify({ formatter: { indentStyle: "space", indentWidth: 2 } }),
      "/workspace/src/index.ts": "const value = 1\n",
    });
    expect(await fs.exists("/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm")).toBe(false);
    const reader = createReader(fs, bucket, manifest);
    const found = await findWasmBundler(reader, "/workspace");
    expect(found?.wasmPath).toContain("@biomejs/wasm-bundler/biome_wasm_bg.wasm");
    const { api, memoryBytes } = await instantiateBiome(install);
    const result = await runBiomeJob(
      bridge,
      {
        wasmPath: found!.wasmPath,
        gluePath: found!.gluePath,
        version: "2.6.12",
        args: ["format", "--write", "src/index.ts"],
        cwd: "/workspace",
        globs: [...DEFAULT_BIOME_GLOBS],
        changedOnly: false,
      },
      async (payload) => {
        expect(payload.wasm.byteLength).toBeGreaterThan(1024 * 1024);
        const files = payload.files.map((file) => ({
          path: file.path,
          content: Buffer.from(file.dataBase64, "base64").toString("utf8"),
        }));
        return runBiomeCommand(
          api,
          {
            command: payload.command as "format",
            write: payload.write,
            unsafe: payload.unsafe,
            cwd: payload.cwd,
            version: payload.version,
            files,
            targets: payload.targets,
            configuration: payload.configuration,
            configPath: payload.configPath,
          },
          memoryBytes,
        );
      },
    );
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/src/index.ts")).toBe("const value = 1;\n");
    expect(result.wasmBytes).toBeGreaterThan(50 * 1024 * 1024);
  }, 360000);
});

function deps(calls: string[]) {
  return {
    env: { PACKAGES: memoryBucket(), MJOLNIR: baseBinding(calls) },
    registry: "https://registry.npmjs.org",
    runnerSource: "",
    workerCommands: new Set<string>(),
  };
}

function baseBinding(calls: string[]): MjolnirNodeBinding {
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
