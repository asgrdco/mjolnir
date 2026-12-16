import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { GH_CLI_COMMIT, GH_WASM_EXEC_GO } from "../src/gh/generated.js";
import { ghShellModuleGroup } from "../src/gh/shell.js";

const core = {
  "shell.js": {
    js: "export class ShellWorker { extraCommands(ws) { return []; } }\n",
  },
};

describe("ghShellModuleGroup", () => {
  it("replaces shell.js, keeps the original, and fetches wasm from the URL", () => {
    const group = ghShellModuleGroup(core, {
      wasmURL: "https://cdn.example/gh.wasm",
    });
    expect(group["shell-base.js"]?.js).toBe(core["shell.js"].js);
    expect(group["shell.js"]?.js).toContain("class ShellWorker extends BaseShellWorker");
    expect(group["shell.js"]?.js).toContain("ghCommand()");
    expect(group["shell.js"]?.js).toContain("./shell-base.js");
    expect(group["gh-bootstrap.js"]?.js).toContain("https://cdn.example/gh.wasm");
    expect(group["gh-wasm-exec.js"]?.js).toContain("globalThis.fs.writeSync");
    expect(group["gh-command.js"]?.js).toContain('from "./gh-run.js"');
    expect(group["gh-run.js"]?.js).toContain('from "./gh-gofs.js"');
    expect(group["mjolnir-user-commands.js"]?.js).toContain("export function extraCommands()");
    expect(GH_CLI_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(GH_WASM_EXEC_GO).toBe("go1.27.5");
  });

  it("embeds the vendored runtime and the Go wasm exec", () => {
    const command = readFileSync(new URL("../vendor/gh-cli/command.js", import.meta.url), "utf8");
    const exec = readFileSync(new URL("../vendor/wasm/wasm_exec.js", import.meta.url), "utf8");
    const group = ghShellModuleGroup(core, { wasmURL: "https://cdn.example/gh.wasm" });
    expect(group["gh-command.js"]?.js).toContain("export function defineGhCommand");
    expect(command).toContain("export function defineGhCommand");
    expect(group["gh-wasm-exec.js"]?.js).toContain("Copyright 2018 The Go Authors");
    expect(exec).toContain(
      "fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));",
    );
  });

  it("can omit gh and still leave the user hook in place", () => {
    const group = ghShellModuleGroup(core, { wasmURL: "https://cdn.example/gh.wasm", includeGh: false });
    expect(group["shell.js"]?.js).not.toContain("ghCommand");
    expect(group["gh-bootstrap.js"]).toBeUndefined();
    expect(group["mjolnir-user-commands.js"]?.js).toContain("extraCommands");
  });
});
