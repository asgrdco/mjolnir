import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { nodeCommand, type MjolnirNodeBinding } from "../src/node/commands.js";
import { integrityOf } from "../src/node/integrity.js";
import { createLiveFs, type LiveResponse } from "../src/node/live-fs.js";
import { npmCi } from "../src/node/npm-ci.js";
import { runQuickJsLive } from "../src/node/quickjs-run.js";
import { packTarGz } from "../src/node/tar.js";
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

async function installedWorkspace() {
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
    "/workspace/suite.js": SCRIPT,
  });
  const installed = await npmCi({ fs, bucket, cwd: "/workspace", fetch: async () => new Response(archive) });
  return { fs, bucket, manifest: installed.manifest };
}

function quickJsBinding(): MjolnirNodeBinding {
  return {
    decide: async () => ({ target: "worker", reason: "worker", unsupported: [] }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    runNode: async () => { throw new Error("snapshot"); },
    setManifest: async () => undefined,
    runQuickJs: async ({ input, bridge }) => runQuickJsLive(input, bridge as { call(op: string, payload: Record<string, unknown>): Promise<LiveResponse> }),
  };
}

describe("quickjs live fs", () => {
  it("evaluates a number", async () => {
    const { acquireQuickJsModule } = await import("../src/node/quickjs-run.js");
    const held = await acquireQuickJsModule();
    const ctx = held.module.newContext();
    try {
      const evaluated = await ctx.evalCodeAsync("1+1");
      expect(ctx.dump(ctx.unwrapResult(evaluated))).toBe(2);
    } finally {
      ctx.dispose();
      held.release();
    }
  }, 30000);
  it("runs the fs suite with sync calls that hit the workspace immediately", async () => {
    const { fs, bucket } = await installedWorkspace();
    const result = await nodeCommand(["suite.js"], { fs, cwd: "/workspace", env: {} }, {
      env: { PACKAGES: bucket, MJOLNIR: quickJsBinding() },
      registry: "https://registry.npmjs.org",
      runnerSource: "",
      workerCommands: new Set(),
      backend: "quickjs",
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toBe("err");
    const results = JSON.parse(result.stdout.slice(result.stdout.indexOf("["))) as Array<{ name: string; ok: boolean; extra: string | null }>;
    expect(results.filter((item) => !item.ok), JSON.stringify(results, null, 2)).toEqual([]);
    expect(await fs.readFile("/workspace/copy.txt")).toBe("sync!");
    expect(await fs.exists("/workspace/node_modules/left-pad/pwn.js")).toBe(false);
  });

  it("requires a relative file from the live workspace", async () => {
    const fs = new InMemoryFs({
      "/workspace/main.js": `const value = require("./lib"); console.log(value);`,
      "/workspace/lib.js": `module.exports = require("./nested") + 1;`,
      "/workspace/nested.js": `module.exports = 41;`,
    });
    const live = createLiveFs({ fs, bucket: memoryBucket(), manifest: { version: 1, roots: [] } });
    const result = await runQuickJsLive({
      filename: "/workspace/main.js",
      source: await fs.readFile("/workspace/main.js"),
      cwd: "/workspace",
      argv: ["node", "main.js"],
      env: {},
    }, live);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("42");
  });

  it("sees a write made outside the process between two sync reads", async () => {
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
    const result = await runQuickJsLive(
      {
        filename: "/workspace/live.js",
        source: `
          const fs = require("fs");
          const first = fs.readFileSync("/workspace/live.txt", "utf8");
          const second = fs.readFileSync("/workspace/live.txt", "utf8");
          console.log(first + "," + second);
        `,
        cwd: "/workspace",
        argv: ["node", "live.js"],
        env: {},
      },
      live,
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("one,two");
  });
});
