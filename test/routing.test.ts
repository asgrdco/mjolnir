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
    const decision = target("echo hi > /workspace/out.txt && npm test");
    expect(decision).toMatchObject({
      target: "container",
      backend: "container-shell",
      reason: "unsupported-command",
      unsupported: ["npm"],
    });
    expect(target("cat file | npm test").target).toBe("container");
    expect(target("ls | grep x || npm run build").unsupported).toEqual(["npm"]);
    expect(target("(echo hi; node server.js)").unsupported).toEqual(["node"]);
  });

  it("looks through wrappers and literal bash -c / eval scripts", () => {
    expect(target("command -v npm").unsupported).toEqual(["npm"]);
    expect(target("exec npm test").unsupported).toEqual(["npm"]);
    expect(target("env -u FOO BAR=1 npm test").unsupported).toEqual(["npm"]);
    expect(target("timeout -k 1 2s npm test").unsupported).toEqual(["npm"]);
    expect(target("xargs -n 1 npm").unsupported).toEqual(["npm"]);
    expect(target("bash -lc 'npm test'").unsupported).toEqual(["npm"]);
    expect(target('eval "echo hi && npm test"').unsupported).toEqual(["npm"]);
    expect(target("xargs echo hello").target).toBe("worker");
    expect(target("bash -c 'echo hi | jq .'").target).toBe("worker");
    expect(target("time npm test").unsupported).toEqual(["npm"]);
  });

  it("sends dynamic command words and opaque scripts to the container", () => {
    expect(target("cmd=npm; $cmd install").reason).toBe("dynamic-command");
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
