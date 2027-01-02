import { describe, expect, it } from "vitest";

import { resetWorkerCliHandlers } from "../src/node/cli-handlers.js";
import { npmCommand, npxCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import { createReader } from "../src/node/reader.js";
import { createSyncFs, emptySnapshot, putFile } from "../src/node/sync-fs.js";
import { ensureTscHandler, findJsCompiler, resetTscHandlerForTests, tscCommand, unsupportedTscReason } from "../src/node/tsc-command.js";
import { runTscJob } from "../src/node/tsc-job.js";
import { runTscCompiler } from "../src/node/tsc-runtime.js";
import { memoryBucket } from "./memory-bucket.js";
import { compileCompiler, typescript603Files, workspaceWithR2Packages, workspaceWithTypescript } from "./tsc-fs.js";

const COMPILER = "/workspace/node_modules/typescript/lib/_tsc.js";

async function runProject(args: string[], extra: Record<string, string> = {}, lib = true) {
  const { fs, bridge } = await workspaceWithTypescript(extra, { lib });
  const started = Date.now();
  const result = await runTscJob(
    bridge,
    { compilerPath: COMPILER, args, cwd: "/workspace", env: {} },
    (input) => runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
  );
  return { fs, result, elapsedMs: Date.now() - started };
}

describe("sync fs", () => {
  it("records misses and refuses writes under node_modules", () => {
    const snapshot = emptySnapshot();
    putFile(snapshot, "/workspace/src/index.ts", new TextEncoder().encode("export {}\n"));
    const memory = createSyncFs(snapshot, () => "/workspace");
    const fs = memory.fs as {
      readFileSync(path: string): Uint8Array;
      writeFileSync(path: string, data: string): void;
      statSync(path: string, options?: { throwIfNoEntry?: boolean }): unknown;
    };
    expect(new TextDecoder().decode(fs.readFileSync("/workspace/src/index.ts"))).toContain("export");
    expect(fs.statSync("/workspace/missing.js", { throwIfNoEntry: false })).toBeUndefined();
    expect(memory.misses.has("/workspace/missing.js")).toBe(true);
    expect(() => fs.writeFileSync("/workspace/node_modules/pkg/x.js", "no")).toThrow(/EROFS/);
  });
});

describe("tsc fallback detection", () => {
  it("flags watch and profile modes", () => {
    expect(unsupportedTscReason(["--watch"])).toBe("--watch");
    expect(unsupportedTscReason(["-w"])).toBe("-w");
    expect(unsupportedTscReason(["--generateTrace", "trace"])).toBe("--generateTrace");
    expect(unsupportedTscReason(["--generateCpuProfile", "p"])).toBe("--generateCpuProfile");
    expect(unsupportedTscReason(["--noEmit"])).toBeNull();
  });

  it("falls back when the workspace has no JS compiler", async () => {
    const { fs } = await workspaceWithTypescript({}, { lib: false });
    await fs.rm("/workspace/node_modules/typescript/lib/_tsc.js");
    const calls: string[] = [];
    const result = await tscCommand(["--version"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls[0]).toMatch(/^container:/);
    expect(result.stdout).toBe("container\n");
  });

  it("falls back for --watch without starting the compiler", async () => {
    const { fs } = await workspaceWithTypescript({}, { lib: false });
    const calls: string[] = [];
    await tscCommand(["--watch"], { fs, cwd: "/workspace", env: {} }, deps(calls));
    expect(calls).toEqual(["container:'tsc' '--watch'"]);
  });
});

describe("TypeScript 6.0.3 on the worker fs", () => {
  it("prints --version", async () => {
    const { result } = await runProject(["--version"], {}, false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Version 6.0.3");
  }, 30000);

  it("typechecks with --noEmit and reports errors", async () => {
    const ok = await runProject(["--noEmit"], {
      "/workspace/tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", noEmit: true },
        include: ["src"],
      }),
      "/workspace/src/index.ts": "export const n: number = 1;\n",
    });
    expect(ok.result.exitCode, ok.result.stderr + ok.result.stdout).toBe(0);

    const bad = await runProject(["--noEmit"], {
      "/workspace/tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
        include: ["src"],
      }),
      "/workspace/src/index.ts": "export const n: number = 'no';\n",
    });
    expect(bad.result.exitCode).not.toBe(0);
    expect(bad.result.stdout + bad.result.stderr).toMatch(/error TS/);
  }, 60000);

  it("emits js, d.ts, map, and tsbuildinfo", async () => {
    const { fs, result } = await runProject(["-p", "tsconfig.json"], {
      "/workspace/tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          declaration: true,
          sourceMap: true,
          incremental: true,
          outDir: "dist",
          rootDir: "src",
        },
        include: ["src"],
      }),
      "/workspace/src/index.ts": "export const n: number = 1;\n",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(await fs.readFile("/workspace/dist/index.js")).toContain("export const n = 1");
    expect(await fs.readFile("/workspace/dist/index.d.ts")).toContain("declare const n");
    expect(await fs.readFile("/workspace/dist/index.js.map")).toContain("index.ts");
    expect(await fs.readFile("/workspace/tsconfig.tsbuildinfo")).toContain("fileNames");
  }, 60000);

  it("resolves @types packages", async () => {
    const { result } = await runProject(["--noEmit"], {
      "/workspace/tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          types: ["demo"],
        },
        include: ["src"],
      }),
      "/workspace/package.json": JSON.stringify({ name: "app", type: "module" }),
      "/workspace/src/index.ts": "export const n: string = DEMO;\n",
      "/workspace/node_modules/@types/demo/package.json": JSON.stringify({ name: "@types/demo", version: "1.0.0" }),
      "/workspace/node_modules/@types/demo/index.d.ts": "declare const DEMO: string;\n",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  }, 60000);

  it("follows tsconfig extends and nodenext resolution", async () => {
    const { result } = await runProject(["--noEmit"], {
      "/workspace/tsconfig.base.json": JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
      }),
      "/workspace/tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src"],
      }),
      "/workspace/package.json": JSON.stringify({ name: "app", type: "module" }),
      "/workspace/src/index.ts": "import { pad } from 'left-pad';\nimport { x } from 'typed-pkg';\nexport const n = pad('a', 2) + x;\n",
      "/workspace/node_modules/left-pad/package.json": JSON.stringify({ name: "left-pad", version: "1.0.0", main: "index.js" }),
      "/workspace/node_modules/left-pad/index.js": "export function pad(s, n) { return String(s).padStart(n); }\n",
      "/workspace/node_modules/typed-pkg/package.json": JSON.stringify({ name: "typed-pkg", version: "1.0.0", types: "index.d.ts" }),
      "/workspace/node_modules/typed-pkg/index.d.ts": "export declare const x: string;\n",
    });
    // An untyped package that was not loaded would be TS2307. Finding the
    // `.js` file and reporting TS7016 means miss-driven reload worked.
    expect(result.stdout + result.stderr).not.toMatch(/error TS2307/);
    expect(result.stdout + result.stderr).toMatch(/error TS7016/);
    expect(result.exitCode).not.toBe(0);
  }, 60000);

  it("supports --showConfig, --listFilesOnly, --init, and project references", async () => {
    const show = await runProject(["--showConfig"], {
      "/workspace/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
      "/workspace/src/index.ts": "export {}\n",
    });
    expect(show.result.exitCode, show.result.stderr).toBe(0);
    expect(show.result.stdout).toContain("strict");

    const listed = await runProject(["--listFilesOnly"], {
      "/workspace/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }),
      "/workspace/src/index.ts": "export {}\n",
    });
    expect(listed.result.exitCode, listed.result.stderr).toBe(0);
    expect(listed.result.stdout).toContain("index.ts");

    const init = await runProject(["--init"], {});
    expect(init.result.exitCode, init.result.stderr).toBe(0);
    expect(await init.fs.readFile("/workspace/tsconfig.json")).toContain("compilerOptions");

    const built = await runProject(["-b", "packages/a"], {
      "/workspace/packages/a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, declaration: true, outDir: "dist", rootDir: "src", strict: true },
        include: ["src"],
      }),
      "/workspace/packages/a/src/index.ts": "export const a = 1;\n",
    });
    expect(built.result.exitCode, built.result.stderr + built.result.stdout).toBe(0);
    expect(await built.fs.readFile("/workspace/packages/a/dist/index.js")).toContain("export const a = 1");
  }, 90000);
});

describe("tsc command entry points", () => {
  it("runs bare tsc through tscCommand", async () => {
    const { fs, bridge } = await workspaceWithTypescript({});
    const result = await tscCommand(["--version"], { fs, cwd: "/workspace", env: {} }, {
      ...deps([]),
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding([]),
          runTsc: async (request) =>
            runTscJob(request.bridge as typeof bridge, request, (input) =>
              runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
            ),
        },
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Version 6.0.3");
  }, 30000);

  it("lets npx tsc hit the registered handler", async () => {
    resetWorkerCliHandlers();
    resetTscHandlerForTests();
    ensureTscHandler();
    const { fs, bridge } = await workspaceWithTypescript({
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [
          {
            dir: "/workspace",
            entries: [{ path: "node_modules/typescript", bins: { tsc: "bin/tsc" }, name: "typescript", version: "6.0.3" }],
          },
        ],
      }),
    });
    const result = await npxCommand(["tsc", "--version"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding([]),
          runTsc: async (request) =>
            runTscJob(request.bridge as typeof bridge, request, (input) =>
              runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
            ),
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    resetWorkerCliHandlers();
    resetTscHandlerForTests();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Version 6.0.3");
  }, 30000);

  it("lets npm run invoke tsc through the handler", async () => {
    resetWorkerCliHandlers();
    resetTscHandlerForTests();
    ensureTscHandler();
    const { fs, bridge } = await workspaceWithTypescript({
      "/workspace/package.json": JSON.stringify({ name: "app", scripts: { typecheck: "tsc --version" } }),
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [
          {
            dir: "/workspace",
            entries: [{ path: "node_modules/typescript", bins: { tsc: "bin/tsc" }, name: "typescript", version: "6.0.3" }],
          },
        ],
      }),
    });
    const result = await npmCommand(["run", "typecheck"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          ...binding([]),
          runTsc: async (request) =>
            runTscJob(request.bridge as typeof bridge, request, (input) =>
              runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
            ),
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    resetWorkerCliHandlers();
    resetTscHandlerForTests();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Version 6.0.3");
  }, 30000);

  it("compiles against R2-mounted node_modules that are not on ctx.fs", async () => {
    const { fs, bridge, bucket, manifest } = await workspaceWithR2Packages(
      {
        "/workspace/tsconfig.json": JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            types: ["demo"],
            noEmit: true,
          },
          include: ["src"],
        }),
        "/workspace/src/index.ts": "export const n: string = DEMO;\n",
      },
      [
        { name: "typescript", version: "6.0.3", files: await typescript603Files() },
        {
          name: "@types/demo",
          version: "1.0.0",
          files: [
            { path: "package.json", data: JSON.stringify({ name: "@types/demo", version: "1.0.0" }) },
            { path: "index.d.ts", data: "declare const DEMO: string;\n" },
          ],
        },
      ],
    );
    expect(await fs.exists("/workspace/node_modules/typescript/lib/_tsc.js")).toBe(false);
    expect(await fs.exists("/workspace/node_modules/@types/demo/index.d.ts")).toBe(false);
    const listed = await bridge.call("readdir", { path: "/workspace/node_modules/typescript/lib" });
    expect(listed.entries?.map((entry) => entry.name)).toEqual(expect.arrayContaining(["_tsc.js", "lib.d.ts", "lib.es2022.d.ts"]));
    const types = await bridge.call("readdir", { path: "/workspace/node_modules/@types/demo" });
    expect(types.entries?.map((entry) => entry.name)).toEqual(expect.arrayContaining(["index.d.ts", "package.json"]));
    const scoped = await bridge.call("readdir", { path: "/workspace/node_modules" });
    expect(scoped.entries?.map((entry) => entry.name)).toEqual(expect.arrayContaining(["typescript", "@types"]));

    const result = await runTscJob(
      bridge,
      { compilerPath: COMPILER, args: ["--noEmit"], cwd: "/workspace", env: {} },
      (input) => runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
    );
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    const command = await tscCommand(["--noEmit"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: bucket,
        MJOLNIR: {
          ...binding([]),
          runTsc: async (request) =>
            runTscJob(request.bridge as typeof bridge, request, (input) =>
              runTscCompiler(input, compileCompiler(input.compilerSource ?? "") as never),
            ),
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(command.exitCode, command.stderr + command.stdout).toBe(0);
    expect(manifest.roots[0]?.entries.some((entry) => entry.path === "node_modules/typescript")).toBe(true);
  }, 180000);

  it("finds the JS compiler under node_modules", async () => {
    const { fs } = await workspaceWithTypescript({}, { lib: false });
    const reader = createReader(fs, memoryBucket(), { version: 1, roots: [] });
    expect(await findJsCompiler(reader, "/workspace")).toBe(COMPILER);
  });
});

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
