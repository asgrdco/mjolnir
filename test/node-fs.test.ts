import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { bundleGraph, GraphFallback } from "../src/node/bundle.js";
import { registerWorkerCli, resetWorkerCliHandlers } from "../src/node/cli-handlers.js";
import { nodeCommand } from "../src/node/commands.js";
import { integrityOf } from "../src/node/integrity.js";
import { createLiveFs } from "../src/node/live-fs.js";
import { FS_MESSAGE_BYTES, WORKER_MODULE_BUDGET } from "../src/node/limits.js";
import { npmCi } from "../src/node/npm-ci.js";
import { createReader } from "../src/node/reader.js";
import { rewriteToCjs } from "../src/node/rewrite.js";
import { runWithModules, type ModuleFn, type RunInput } from "../src/node/runtime.js";
import { packTarGz } from "../src/node/tar.js";
import { memoryBucket } from "./memory-bucket.js";

const SCRIPT = `
const fs = require("fs/promises");
const results = [];
function check(name, ok, extra) { results.push({ name, ok: !!ok, extra: extra == null ? null : String(extra) }); }

await fs.writeFile("/workspace/sync.txt", "sync");
check("writeFile", await fs.readFile("/workspace/sync.txt", "utf8") === "sync");
await fs.appendFile("/workspace/sync.txt", "!");
check("append", await fs.readFile("/workspace/sync.txt", "utf8") === "sync!");
await fs.mkdir("/workspace/dir/nested", { recursive: true });
check("mkdir", (await fs.stat("/workspace/dir/nested")).isDirectory());
check("readdir", (await fs.readdir("/workspace/dir")).includes("nested"));
check("readdir-types", (await fs.readdir("/workspace/dir", { withFileTypes: true })).some((entry) => entry.isDirectory() && entry.name === "nested"));
await fs.rename("/workspace/sync.txt", "/workspace/renamed.txt");
check("rename", (await fs.stat("/workspace/renamed.txt")).isFile());
await fs.symlink("/workspace/renamed.txt", "/workspace/link.txt");
check("readlink", await fs.readlink("/workspace/link.txt") === "/workspace/renamed.txt");
check("lstat", (await fs.lstat("/workspace/link.txt")).isSymbolicLink());
check("realpath", await fs.realpath("/workspace/link.txt") === "/workspace/renamed.txt");
await fs.access("/workspace/renamed.txt", fs.constants.R_OK);
const handle = await fs.open("/workspace/renamed.txt", "r");
const buf = new Uint8Array(5);
const read = await handle.read(buf, 0, 5, 0);
await handle.close();
check("open-read", read.bytesRead === 5 && new TextDecoder().decode(buf) === "sync!");
await fs.chmod("/workspace/renamed.txt", 0o600);
check("chmod", ((await fs.stat("/workspace/renamed.txt")).mode & 511) === 384);
await fs.copyFile("/workspace/renamed.txt", "/workspace/copy.txt");
check("copy", await fs.readFile("/workspace/copy.txt", "utf8") === "sync!");
await fs.rm("/workspace/dir", { recursive: true });
let missing = false;
try { await fs.stat("/workspace/dir"); } catch (error) { missing = error.code === "ENOENT"; }
check("rm", missing);
let erofs = "";
try { await fs.writeFile("/workspace/node_modules/left-pad/pwn.js", "x"); }
catch (error) { erofs = error.code; }
check("erofs", erofs === "EROFS", erofs);
check("mount-read", (await fs.readFile("/workspace/node_modules/left-pad/index.js", "utf8")).includes("padStart"));
let accessCode = "";
try { await fs.access("/workspace/node_modules/left-pad/index.js", fs.constants.W_OK); }
catch (error) { accessCode = error.code; }
check("access-erofs", accessCode === "EROFS", accessCode);
check("bin-link", (await fs.readlink("/workspace/node_modules/.bin/left-pad")).endsWith("/cli.js"));
process.stdout.write("out");
process.stderr.write("err");
console.log(JSON.stringify(results));
`;

function compile(source: string, asyncMain: boolean): ModuleFn {
  const body = rewriteToCjs(source);
  if (asyncMain) {
    return new Function(
      "require",
      "module",
      "exports",
      "__filename",
      "__dirname",
      "process",
      "Buffer",
      "console",
      `return (async () => {\n${body}\n})();`,
    ) as ModuleFn;
  }
  return new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    "process",
    "Buffer",
    "console",
    body,
  ) as ModuleFn;
}

function inputFor(filename: string): RunInput {
  return {
    filename,
    entryId: filename,
    argv: ["node", filename],
    execArgv: [],
    cwd: "/workspace",
    env: {},
    stdin: "",
  };
}

async function installed() {
  const archive = await packTarGz([
    { name: "package/package.json", data: new TextEncoder().encode(JSON.stringify({ name: "left-pad", version: "1.3.0", main: "index.js", bin: { "left-pad": "cli.js" } })) },
    { name: "package/index.js", data: new TextEncoder().encode("module.exports = (text, width) => String(text).padStart(width);\n") },
    { name: "package/cli.js", data: new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('pad');\n") },
  ]);
  const integrity = integrityOf(archive);
  const bucket = memoryBucket();
  const fs = new InMemoryFs({
    "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
    "/workspace/package-lock.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "1.0.0" },
        "node_modules/left-pad": { version: "1.3.0", resolved: "https://registry.example/left-pad.tgz", integrity, bin: { "left-pad": "cli.js" } },
      },
    }),
  });
  const installed = await npmCi({ fs, bucket, cwd: "/workspace", fetch: async () => new Response(archive) });
  return { fs, bucket, manifest: installed.manifest };
}

describe("live fs/promises", () => {
  it("runs the promise fs API against the workspace and keeps the package mount read-only", async () => {
    const { fs, bucket, manifest } = await installed();
    const filename = "/workspace/[fs-suite].js";
    const live = createLiveFs({ fs, bucket, manifest });
    const result = await runWithModules(inputFor(filename), { [filename]: compile(SCRIPT, true) }, live);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("err");
    const results = JSON.parse(result.stdout.slice(result.stdout.indexOf("["))) as Array<{ name: string; ok: boolean }>;
    expect(results.filter((item) => !item.ok), JSON.stringify(results, null, 2)).toEqual([]);
    expect(await fs.readFile("/workspace/copy.txt")).toBe("sync!");
    expect(await fs.exists("/workspace/node_modules/left-pad/pwn.js")).toBe(false);
  });

  it("sees a write made outside the process between two reads, including a file past the message cap", async () => {
    const fs = new InMemoryFs({ "/workspace/live.txt": "one" });
    const bucket = memoryBucket();
    let reads = 0;
    const live = createLiveFs({
      fs,
      bucket,
      manifest: { version: 1, roots: [] },
      afterRead: async (path) => {
        reads += 1;
        if (reads === 1 && path === "/workspace/live.txt") await fs.writeFile(path, "two");
      },
    });
    const filename = "/workspace/live.js";
    const source = `
      const fs = require("fs/promises");
      const first = await fs.readFile("/workspace/live.txt", "utf8");
      const second = await fs.readFile("/workspace/live.txt", "utf8");
      console.log(first + "," + second);
    `;
    const result = await runWithModules(inputFor(filename), { [filename]: compile(source, true) }, live);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("one,two");

    const big = "x".repeat(FS_MESSAGE_BYTES + 20);
    await fs.writeFile("/workspace/big.txt", big);
    const bigSource = `
      const fs = require("fs/promises");
      const text = await fs.readFile("/workspace/big.txt", "utf8");
      console.log(String(text.length));
    `;
    const bigResult = await runWithModules(inputFor("/workspace/big.js"), { "/workspace/big.js": compile(bigSource, true) }, live);
    expect(bigResult.exitCode, bigResult.stderr).toBe(0);
    expect(bigResult.stdout.trim()).toBe(String(big.length));
  });

  it("returns the exit code from process.exit after a live write", async () => {
    const fs = new InMemoryFs({ "/workspace/.keep": "" });
    const filename = "/workspace/[exit].js";
    const source = `await require("fs/promises").writeFile("/workspace/before-exit.txt", "yes"); process.exit(4);`;
    const live = createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
    const result = await runWithModules(inputFor(filename), { [filename]: compile(source, true) }, live);
    expect(result.exitCode, result.stderr).toBe(4);
    expect(await fs.readFile("/workspace/before-exit.txt")).toBe("yes");
  });

  it("routes child_process.exec through the shell and refuses the sync forms", async () => {
    const seen: string[] = [];
    const filename = "/workspace/[child].js";
    const source = `
      const cp = require("child_process");
      let sync = "";
      try { cp.execSync("make"); } catch (error) { sync = error.code; }
      const ran = await new Promise((resolve) => {
        cp.exec("make test", (error, stdout) => resolve(JSON.stringify({ code: error && error.code, stdout, sync })));
      });
      console.log(ran);
    `;
    const result = await runWithModules(
      inputFor(filename),
      { [filename]: compile(source, true) },
      {
        call: async () => ({ error: "ENOSYS", message: "unused" }),
        shell: async (command) => {
          seen.push(command);
          return { stdout: "made\n", stderr: "", exitCode: 0 };
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen).toEqual(["make test"]);
    expect(JSON.parse(result.stdout)).toEqual({ code: null, stdout: "made\n", sync: "ENOSYS" });
  });

  it("stops a module graph that would exceed the worker limit", async () => {
    const reader = {
      stat: async () => ({ kind: "file" as const }),
      read: async () => new TextEncoder().encode("module.exports = 1;\n"),
    };
    await expect(
      bundleGraph(reader, { filename: "/workspace/big.js", source: `require("./huge.js");\n${"x".repeat(50)}` }, 40),
    ).rejects.toThrow(/64 MiB|module limit/);
    expect(WORKER_MODULE_BUDGET).toBeLessThan(64 * 1024 * 1024);
  });
});

describe("sync fs preflight", () => {
  const reader = {
    stat: async (path: string) => {
      if (path === "/workspace/dep.js" || path === "/workspace/node_modules/pkg/index.js" || path === "/workspace/node_modules/pkg/package.json") {
        return { kind: "file" as const };
      }
      return null;
    },
    read: async (path: string) => {
      if (path === "/workspace/dep.js") return new TextEncoder().encode('require("fs");\n');
      if (path === "/workspace/node_modules/pkg/package.json") return new TextEncoder().encode('{"main":"index.js"}');
      if (path === "/workspace/node_modules/pkg/index.js") return new TextEncoder().encode('import "node:fs";\n');
      return null;
    },
  };

  it("sends sync fs, node:fs, a transitive dep, and a dynamic specifier to the container", async () => {
    const cases = [
      'require("fs");\n',
      'import "node:fs";\n',
      'require("./dep.js");\n',
      'require("pkg");\n',
      "const name = process.argv[2]; require(name);\n",
      "const name = process.argv[2]; await import(name);\n",
    ];
    for (const source of cases) {
      await expect(bundleGraph(reader, { filename: "/workspace/main.js", source })).rejects.toBeInstanceOf(GraphFallback);
    }
    const ok = await bundleGraph(
      { stat: async () => ({ kind: "file" as const }), read: async () => new TextEncoder().encode("module.exports = 1;\n") },
      { filename: "/workspace/ok.js", source: 'const fs = require("fs/promises");\n' },
    );
    expect(ok.entryId).toBe("/workspace/ok.js");
  });

  it("falls back to the container before the worker runs", async () => {
    const fs = new InMemoryFs({ "/workspace/sync.js": 'require("fs").readFileSync("/workspace/sync.js");\n' });
    const calls: string[] = [];
    const result = await nodeCommand(["sync.js"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          decide: async () => ({ target: "worker", reason: "worker", unsupported: [] }),
          exec: async (command, options) => {
            calls.push(`${options.backend}:${command}`);
            return { stdout: "container\n", stderr: "", exitCode: 0 };
          },
          runNode: async () => {
            throw new Error("worker should not start");
          },
          setManifest: async () => undefined,
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    expect(result.stdout).toBe("container\n");
    expect(calls).toEqual(["container:'node' 'sync.js'"]);
  });
});

describe("live fs range cache", () => {
  it("rereads a file after an outside write changes its size or mtime", async () => {
    const fs = new InMemoryFs({ "/workspace/big.log": "a".repeat(FS_MESSAGE_BYTES + 8) });
    const live = createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
    const first = await live.call("read", { path: "/workspace/big.log", offset: 0, length: 4 });
    expect(Buffer.from(first.dataBase64 ?? "", "base64").toString()).toBe("aaaa");
    await fs.writeFile("/workspace/big.log", "b".repeat(FS_MESSAGE_BYTES + 16));
    const second = await live.call("read", { path: "/workspace/big.log", offset: 0, length: 4 });
    expect(Buffer.from(second.dataBase64 ?? "", "base64").toString()).toBe("bbbb");
    expect(second.size).toBe(FS_MESSAGE_BYTES + 16);
  });

  it("reuses ranged bytes while size and mtime stay the same", async () => {
    const fs = new InMemoryFs({ "/workspace/big.log": "a".repeat(FS_MESSAGE_BYTES + 8) });
    const live = createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
    const first = await live.call("read", { path: "/workspace/big.log", offset: 0, length: 4 });
    const second = await live.call("read", { path: "/workspace/big.log", offset: 4, length: 4 });
    expect(Buffer.from(first.dataBase64 ?? "", "base64").toString()).toBe("aaaa");
    expect(Buffer.from(second.dataBase64 ?? "", "base64").toString()).toBe("aaaa");
    expect(second.size).toBe(FS_MESSAGE_BYTES + 8);
  });

  it("rereads a same-size file after an outside write changes mtime", async () => {
    const original = "a".repeat(FS_MESSAGE_BYTES + 8);
    const fs = new InMemoryFs({ "/workspace/big.log": original });
    const live = createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
    const before = await fs.stat("/workspace/big.log");
    await live.call("read", { path: "/workspace/big.log", offset: 0, length: 4 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile("/workspace/big.log", "b".repeat(FS_MESSAGE_BYTES + 8));
    const after = await fs.stat("/workspace/big.log");
    expect(after.size).toBe(before.size);
    expect(after.mtime.getTime()).not.toBe(before.mtime.getTime());
    const second = await live.call("read", { path: "/workspace/big.log", offset: 0, length: 4 });
    expect(Buffer.from(second.dataBase64 ?? "", "base64").toString()).toBe("bbbb");
  });
});

describe("cli handler seam", () => {
  it("lets a registered handler answer before the generic graph walk", async () => {
    resetWorkerCliHandlers();
    registerWorkerCli({
      bins: ["biome"],
      async run(invocation) {
        return { stdout: `handled ${invocation.bin}\n`, stderr: "", exitCode: 0 };
      },
    });
    const fs = new InMemoryFs({
      "/workspace/.mjolnir/node-mount.json": JSON.stringify({
        version: 1,
        roots: [{ dir: "/workspace", entries: [{ path: "node_modules/biome", integrity: "sha512-x", bins: { biome: "cli.js" } }] }],
      }),
    });
    const { npxCommand } = await import("../src/node/commands.js");
    const result = await npxCommand(["biome"], { fs, cwd: "/workspace", env: {} }, {
      env: {
        PACKAGES: memoryBucket(),
        MJOLNIR: {
          decide: async () => ({ target: "worker", reason: "worker", unsupported: [] }),
          exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          runNode: async () => { throw new Error("no"); },
          setManifest: async () => undefined,
        },
      },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
    });
    resetWorkerCliHandlers();
    expect(result.stdout).toBe("handled biome\n");
  });
});
