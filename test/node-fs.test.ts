import { Bash, InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { bundleGraph } from "../src/node/bundle.js";
import { integrityOf } from "../src/node/integrity.js";
import { npmCi } from "../src/node/npm-ci.js";
import { rewriteToCjs } from "../src/node/rewrite.js";
import { runWithModules, type ModuleFn, type RunInput } from "../src/node/runtime.js";
import { buildSnapshot, createReader } from "../src/node/snapshot.js";
import { applyOps } from "../src/node/apply.js";
import { packTarGz } from "../src/node/tar.js";
import { WORKER_MODULE_BUDGET } from "../src/node/limits.js";
import { memoryBucket } from "./memory-bucket.js";

const SCRIPT = `
const fs = require("fs");
const fsp = require("fs/promises");
const results = [];
function check(name, ok, extra) { results.push({ name, ok: !!ok, extra: extra == null ? null : String(extra) }); }

fs.writeFileSync("/workspace/sync.txt", "sync");
check("writeFileSync", fs.readFileSync("/workspace/sync.txt", "utf8") === "sync");

await new Promise((resolve, reject) => {
  fs.writeFile("/workspace/cb.txt", "cb", (err) => {
    if (err) return reject(err);
    fs.readFile("/workspace/cb.txt", "utf8", (err2, data) => {
      if (err2) reject(err2);
      else { check("callback", data === "cb"); resolve(); }
    });
  });
});

await fsp.writeFile("/workspace/pro.txt", "pro");
check("promises", await fsp.readFile("/workspace/pro.txt", "utf8") === "pro");

await new Promise((resolve, reject) => {
  const stream = fs.createWriteStream("/workspace/stream.txt");
  stream.on("finish", resolve);
  stream.on("error", reject);
  stream.end("stream");
});
let streamed = "";
for await (const chunk of fs.createReadStream("/workspace/stream.txt", { encoding: "utf8" })) streamed += chunk;
check("streams", streamed === "stream");

const st = fs.statSync("/workspace/pro.txt");
check("stat", st.isFile() && st.size === 3);

fs.mkdirSync("/workspace/dir/nested", { recursive: true });
check("mkdir", fs.statSync("/workspace/dir/nested").isDirectory());
check("readdir", fs.readdirSync("/workspace/dir").includes("nested"));
check("readdir-types", fs.readdirSync("/workspace/dir", { withFileTypes: true }).some((entry) => entry.isDirectory() && entry.name === "nested"));

fs.renameSync("/workspace/sync.txt", "/workspace/renamed.txt");
check("rename", fs.existsSync("/workspace/renamed.txt") && !fs.existsSync("/workspace/sync.txt"));
fs.symlinkSync("/workspace/renamed.txt", "/workspace/link.txt");
check("readlink", fs.readlinkSync("/workspace/link.txt") === "/workspace/renamed.txt");
check("lstat", fs.lstatSync("/workspace/link.txt").isSymbolicLink());
check("realpath", fs.realpathSync("/workspace/link.txt") === "/workspace/renamed.txt");
fs.accessSync("/workspace/renamed.txt", fs.constants.R_OK);
check("access", true);

const fd = fs.openSync("/workspace/renamed.txt", "r");
const buf = Buffer.alloc(4);
const n = fs.readSync(fd, buf, 0, 4, 0);
fs.closeSync(fd);
check("fd", n === 4 && buf.toString() === "sync");
fs.appendFileSync("/workspace/renamed.txt", "!");
check("append", fs.readFileSync("/workspace/renamed.txt", "utf8") === "sync!");
fs.chmodSync("/workspace/renamed.txt", 0o600);
check("chmod", (fs.statSync("/workspace/renamed.txt").mode & 511) === 384);
fs.copyFileSync("/workspace/renamed.txt", "/workspace/copy.txt");
check("copy", fs.readFileSync("/workspace/copy.txt", "utf8") === "sync!");

fs.rmSync("/workspace/dir", { recursive: true });
check("rm", !fs.existsSync("/workspace/dir"));

const watched = [];
const watcher = fs.watch("/workspace", (event, filename) => watched.push(String(event) + ":" + filename));
fs.writeFileSync("/workspace/watched.txt", "w");
watcher.close();
check("watch", watched.length > 0, watched.join(","));

let erofs = "";
try { fs.writeFileSync("/workspace/node_modules/left-pad/pwn.js", "x"); }
catch (error) { erofs = error.code; }
check("erofs", erofs === "EROFS", erofs);
check("mount-read", fs.readFileSync("/workspace/node_modules/left-pad/index.js", "utf8").includes("padStart"));
let accessCode = "";
try { await fsp.access("/workspace/node_modules/left-pad/index.js", fs.constants.W_OK); }
catch (error) { accessCode = error.code; }
check("access-erofs", accessCode === "EROFS", accessCode);
check("bin-link", fs.readlinkSync("/workspace/node_modules/.bin/left-pad").endsWith("/cli.js"));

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

describe("emulated node fs", () => {
  it("runs the fs API against the workspace and keeps the package mount read-only", async () => {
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
    const snapshot = await buildSnapshot(fs, bucket, installed.manifest, "/workspace");
    const filename = "/workspace/[fs-suite].js";
    const input: RunInput = {
      filename,
      entryId: filename,
      argv: ["node", filename],
      execArgv: [],
      cwd: "/workspace",
      env: { PATH: "/usr/bin" },
      stdin: "",
      snapshot: snapshot.nodes,
      readonlyPrefixes: snapshot.readonlyPrefixes,
    };
    const result = await runWithModules(input, { [filename]: compile(SCRIPT, true) });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("err");
    expect(result.stdout.startsWith("out")).toBe(true);
    const results = JSON.parse(result.stdout.slice(3)) as Array<{ name: string; ok: boolean; extra: string | null }>;
    const failed = results.filter((item) => !item.ok);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);

    await applyOps(fs, result.ops);
    const bash = new Bash({ fs, cwd: "/workspace" });
    const cat = await bash.exec("cat /workspace/copy.txt");
    expect(cat.stdout).toBe("sync!");
    expect(cat.exitCode).toBe(0);
    expect(await fs.exists("/workspace/node_modules/left-pad/pwn.js")).toBe(false);
    const reader = createReader(fs, bucket, installed.manifest);
    expect(await reader.read("/workspace/node_modules/left-pad/index.js")).toBeTruthy();
  });

  it("returns the exit code from process.exit and still flushes earlier writes", async () => {
    const fs = new InMemoryFs();
    const filename = "/workspace/[exit].js";
    const source = `require("fs").writeFileSync("/workspace/before-exit.txt", "yes"); process.exit(4);`;
    const result = await runWithModules(
      {
        filename,
        entryId: filename,
        argv: ["node", filename],
        execArgv: [],
        cwd: "/workspace",
        env: {},
        stdin: "",
        snapshot: [{ path: "/workspace", kind: "dir", mode: 0o755 }],
        readonlyPrefixes: [],
      },
      { [filename]: compile(source, false) },
    );
    expect(result.exitCode, result.stderr).toBe(4);
    await applyOps(fs, result.ops);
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
      {
        filename,
        entryId: filename,
        argv: ["node", filename],
        execArgv: [],
        cwd: "/workspace",
        env: {},
        stdin: "",
        snapshot: [{ path: "/workspace", kind: "dir", mode: 0o755 }],
        readonlyPrefixes: [],
      },
      { [filename]: compile(source, true) },
      {
        readFile: async () => null,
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
