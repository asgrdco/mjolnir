import { describe, expect, it } from "vitest";

import { buildWorkerCommands } from "../src/commands.js";
import { decideBackend } from "../src/routing.js";

const commands = buildWorkerCommands();

function target(command: string, set: ReadonlySet<string> = commands) {
  return decideBackend(command, set);
}

describe("decideBackend", () => {
  it("keeps worker commands, builtins, and the preconfigured tools on the worker", () => {
    for (const command of [
      "echo hi",
      "cat file | jq .",
      "git status && echo ok",
      "curl -s https://example.com | python3 -c 'print(1)'",
      "gh api user",
      "cd /workspace && ls",
      "FOO=1 grep -n TODO README.md",
      "if true; then echo hi; fi",
      "echo $(git rev-parse HEAD)",
    ]) {
      const decision = target(command);
      expect(decision.target, command).toBe("worker");
      expect(decision.backend).toBe("worker-shell");
      expect(decision.reason).toBe("worker");
    }
  });

  it("sends the whole script to the container when any command is unsupported", () => {
    const decision = target("echo hi > /workspace/out.txt && make test");
    expect(decision).toMatchObject({
      target: "container",
      backend: "container-shell",
      reason: "unsupported-command",
      unsupported: ["make"],
    });
    expect(target("cat file | make test").target).toBe("container");
    expect(target("ls | grep x || cargo build").unsupported).toEqual(["cargo"]);
    expect(target("(echo hi; make server)").unsupported).toEqual(["make"]);
  });

  it("keeps npm, npx, and node on the worker, including a script that only uses them", () => {
    expect(target("npm ci").target).toBe("worker");
    expect(target("npm test").target).toBe("worker");
    expect(target("npx eslint src").target).toBe("worker");
    expect(target("node server.js").target).toBe("worker");
    expect(target("echo hi > /workspace/out.txt && npm test").target).toBe("worker");
    expect(target("(echo hi; node server.js)").target).toBe("worker");
  });

  it("looks through wrappers and literal bash -c / eval scripts", () => {
    expect(target("command -v make").unsupported).toEqual(["make"]);
    expect(target("exec make test").unsupported).toEqual(["make"]);
    expect(target("env -u FOO BAR=1 make test").unsupported).toEqual(["make"]);
    expect(target("timeout -k 1 2s make test").unsupported).toEqual(["make"]);
    expect(target("xargs -n 1 make").unsupported).toEqual(["make"]);
    expect(target("bash -lc 'make test'").unsupported).toEqual(["make"]);
    expect(target('eval "echo hi && make test"').unsupported).toEqual(["make"]);
    expect(target("xargs echo hello").target).toBe("worker");
    expect(target("bash -c 'echo hi | jq .'").target).toBe("worker");
    expect(target("bash -c 'npm test'").target).toBe("worker");
    expect(target("time make test").unsupported).toEqual(["make"]);
    expect(target("time npm test").target).toBe("worker");
  });

  it("sends dynamic command words and opaque scripts to the container", () => {
    expect(target("cmd=make; $cmd install").reason).toBe("dynamic-command");
    expect(target("bash script.sh").reason).toBe("dynamic-command");
    expect(target("source ./script.sh").reason).toBe("dynamic-command");
    expect(target(". ./script.sh").reason).toBe("dynamic-command");
    expect(target('eval "$cmd"').reason).toBe("dynamic-command");
  });

  it("sends text just-bash cannot parse to the container", () => {
    const decision = target('echo "unterminated');
    expect(decision.reason).toBe("parse-error");
    expect(decision.target).toBe("container");
  });

  it("honours a custom worker set and backend ids", () => {
    const only = new Set(["echo"]);
    expect(decideBackend("echo hi", only).target).toBe("worker");
    expect(decideBackend("cat file", only).reason).toBe("unsupported-command");
    expect(
      decideBackend("echo hi", only, {
        workerBackendId: "shell",
        containerBackendId: "box",
      }).backend,
    ).toBe("shell");
    expect(
      decideBackend("npm test", only, {
        workerBackendId: "shell",
        containerBackendId: "box",
      }).backend,
    ).toBe("box");
  });
});
