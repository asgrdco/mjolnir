import { parse } from "just-bash";

import type { RouteDecision } from "./types.js";

const MAX_WRAPPER_DEPTH = 8;

interface WordNode {
  type?: string;
  parts?: WordPart[];
}

interface WordPart {
  type?: string;
  value?: string;
  parts?: WordPart[];
  pattern?: string;
}

interface SimpleCommandNode {
  type: "SimpleCommand";
  name?: WordNode;
  args?: WordNode[];
}

export interface DecideBackendOptions {
  workerBackendId?: string;
  containerBackendId?: string;
}

/**
 * Choose a backend for a whole script.
 *
 * The script is not split. A pipeline, `&&` / `||` list, or compound
 * command runs entirely on the worker or entirely on the container, so
 * pipes and redirections keep one shell's semantics. Files still cross
 * the boundary between separate exec calls, because both backends use
 * the same workspace.
 *
 * A script stays on the worker only when every command word is a static
 * literal in `workerCommands`. just-bash builtins and core commands are
 * in that set; `git`, `curl`, `jq`, `python`, `python3`, `gh`, `npm`,
 * `npx`, `node`, `tsc`, and `biome` are too, unless the caller removed them. Removing
 * any one of `npm`, `npx`, or `node` removes `tsc` and `biome` as well.
 *
 * The whole script goes to the container when:
 * - any static command word is outside the set (`cat file | make test`);
 * - a command word is not a static literal (`$cmd install`);
 * - `bash` / `sh` is asked to run a file, or `source` / `.` reads one
 *   (the file is not visible here);
 * - `bash -c` / `sh -c` / `eval` hides a script that itself needs the
 *   container;
 * - just-bash cannot parse the text (the container's bash might).
 *
 * `env`, `timeout`, `xargs`, `exec`, `command`, and `builtin` are
 * unwrapped far enough to see the command they invoke. `command -v npm`
 * counts as `npm`: the worker would otherwise report it missing.
 */
export function decideBackend(
  command: string,
  workerCommands: ReadonlySet<string>,
  options: DecideBackendOptions = {},
): RouteDecision {
  const workerBackendId = options.workerBackendId ?? "worker-shell";
  const containerBackendId = options.containerBackendId ?? "container-shell";
  const unsupported = new Set<string>();
  let dynamic = false;

  let ast: unknown;
  try {
    ast = parse(command);
  } catch {
    return {
      backend: containerBackendId,
      target: "container",
      reason: "parse-error",
      unsupported: [],
    };
  }

  visit(ast, 0);

  if (unsupported.size > 0) {
    return {
      backend: containerBackendId,
      target: "container",
      reason: "unsupported-command",
      unsupported: [...unsupported],
    };
  }
  if (dynamic) {
    return {
      backend: containerBackendId,
      target: "container",
      reason: "dynamic-command",
      unsupported: [],
    };
  }
  return {
    backend: workerBackendId,
    target: "worker",
    reason: "worker",
    unsupported: [],
  };

  function visit(node: unknown, depth: number): void {
    if (!node || typeof node !== "object") return;
    if (isSimpleCommand(node)) noteCommand(node, depth);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) visit(item, depth);
      } else {
        visit(value, depth);
      }
    }
  }

  function noteCommand(commandNode: SimpleCommandNode, depth: number): void {
    const name = staticText(commandNode.name);
    if (name === null) {
      dynamic = true;
      return;
    }
    if (name.length === 0) return;
    if (!workerCommands.has(name)) unsupported.add(name);
    if (!workerCommands.has(name)) return;
    if (depth >= MAX_WRAPPER_DEPTH) {
      dynamic = true;
      return;
    }
    inspectWrapper(name, commandNode.args ?? [], depth);
  }

  function inspectWrapper(name: string, args: WordNode[], depth: number): void {
    if (name === "source" || name === ".") {
      if (args.length > 0) dynamic = true;
      return;
    }
    if (name === "bash" || name === "sh") {
      inspectShell(args, depth);
      return;
    }
    if (name === "eval") {
      inspectEval(args, depth);
      return;
    }
    const inner = invokedCommand(name, args);
    if (inner === "dynamic") {
      dynamic = true;
      return;
    }
    if (inner === undefined) return;
    if (!workerCommands.has(inner)) unsupported.add(inner);
  }

  function inspectShell(args: WordNode[], depth: number): void {
    let script: string | null | undefined;
    let sawFile = false;
    for (let i = 0; i < args.length; i += 1) {
      const text = staticText(args[i]);
      if (text === null) {
        dynamic = true;
        return;
      }
      if (text === "-c" || (text.startsWith("-") && text.includes("c") && !text.startsWith("--"))) {
        const next = args[i + 1];
        script = next === undefined ? null : staticText(next);
        break;
      }
      if (text.startsWith("-")) continue;
      sawFile = true;
    }
    if (script === null) {
      dynamic = true;
      return;
    }
    if (typeof script === "string") {
      try {
        visit(parse(script), depth + 1);
      } catch {
        dynamic = true;
      }
      return;
    }
    if (sawFile) dynamic = true;
  }

  function inspectEval(args: WordNode[], depth: number): void {
    const parts: string[] = [];
    for (const arg of args) {
      const text = staticText(arg);
      if (text === null) {
        dynamic = true;
        return;
      }
      parts.push(text);
    }
    if (parts.length === 0) return;
    try {
      visit(parse(parts.join(" ")), depth + 1);
    } catch {
      dynamic = true;
    }
  }
}

function invokedCommand(wrapper: string, args: WordNode[]): string | "dynamic" | undefined {
  if (wrapper !== "env" && wrapper !== "timeout" && wrapper !== "xargs" && wrapper !== "exec" && wrapper !== "command" && wrapper !== "builtin") {
    return undefined;
  }
  const positionals: Array<string | null> = [];
  const flagsWithValue = flagArgs(wrapper);
  for (let i = 0; i < args.length; i += 1) {
    const text = staticText(args[i]);
    if (text === null) return "dynamic";
    if (text === "--") {
      for (const rest of args.slice(i + 1)) {
        const value = staticText(rest);
        if (value === null) return "dynamic";
        positionals.push(value);
      }
      break;
    }
    if (text.startsWith("-") && text.length > 1) {
      const key = text.includes("=") ? text.slice(0, text.indexOf("=")) : text;
      if (!text.includes("=") && flagsWithValue.has(key)) i += 1;
      continue;
    }
    if (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) continue;
    positionals.push(text);
  }

  if (wrapper === "timeout") {
    const durationAt = positionals.findIndex((value) => value !== null && isDuration(value));
    const command = positionals[durationAt === -1 ? 0 : durationAt + 1];
    if (command === null) return "dynamic";
    return command;
  }
  const command = positionals[0];
  if (command === null) return "dynamic";
  return command;
}

function flagArgs(wrapper: string): Set<string> {
  switch (wrapper) {
    case "env":
      return new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]);
    case "timeout":
      return new Set(["-k", "-s", "--kill-after", "--signal"]);
    case "xargs":
      return new Set(["-I", "-i", "-L", "-n", "-P", "-a", "-d", "-E", "-s", "-J"]);
    case "exec":
      return new Set(["-a", "-c"]);
    default:
      return new Set();
  }
}

function isDuration(value: string): boolean {
  return /^[0-9]+(\.[0-9]+)?[smhd]?$/.test(value);
}

function isSimpleCommand(node: object): node is SimpleCommandNode {
  return (node as { type?: string }).type === "SimpleCommand";
}

function staticText(word: WordNode | undefined): string | null {
  if (!word) return null;
  if (word.type === "SingleQuoted" && typeof word.parts === "undefined" && "value" in word) {
    return (word as { value?: string }).value ?? "";
  }
  const parts = word.parts;
  if (!parts) {
    if (word.type === "Literal" || word.type === "Escaped") return (word as { value?: string }).value ?? "";
    return null;
  }
  let out = "";
  for (const part of parts) {
    const bit = staticPart(part);
    if (bit === null) return null;
    out += bit;
  }
  return out;
}

function staticPart(part: WordPart): string | null {
  switch (part.type) {
    case "Literal":
    case "Escaped":
      return part.value ?? "";
    case "SingleQuoted":
      return part.value ?? "";
    case "DoubleQuoted":
    case "AnsiCQuoted":
      return staticText({ parts: part.parts ?? [] });
    case "Glob":
      return part.pattern === "[" ? "[" : null;
    default:
      return null;
  }
}
