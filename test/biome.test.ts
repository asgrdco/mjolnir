import { describe, expect, it } from "vitest";

import { resetWorkerCliHandlers } from "../src/node/cli-handlers.js";
import { BIOME_REV_KEY, detectChangedBiomeFiles, seedBiomeCursor, writeBiomeRev } from "../src/node/biome-changed.js";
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
  options: { changedOnly?: boolean; globs?: string[] } = {},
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
      cwd: "/workspace",
      globs: options.globs ?? [...DEFAULT_BIOME_GLOBS],
      changedOnly: options.changedOnly ?? false,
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
});

describe("biome fallback and entry points", () => {
  it("falls back when wasm-bundler is missing", async () => {
    const { fs } = await workspaceWithBiome();
    await fs.rm("/workspace/node_modules/@biomejs/wasm-bundler/biome_wasm_bg.wasm");
    const calls: string[] = [];
    const result = await biomeCommand(["check"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls[0]).toMatch(/^container:/);
    expect(result.stdout).toBe("container\n");
  });

  it("falls back for --watch without starting Biome", async () => {
    const { fs } = await workspaceWithBiome();
    const calls: string[] = [];
    await biomeCommand(["check", "--watch"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls).toEqual(["container:'biome' 'check' '--watch'"]);
  });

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
