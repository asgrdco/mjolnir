import { getCommandNames } from "just-bash";

import type { CommandCustomization } from "./types.js";

/**
 * just-bash commands `@cloudflare/computer` ships outside the always-on
 * core group. They are absent from the worker until that group is passed
 * to `commands`.
 */
export const OPTIONAL_SHELL_COMMANDS = {
  curl: ["curl"],
  "html-to-markdown": ["html-to-markdown"],
  python: ["python3", "python"],
  sqlite: ["sqlite3"],
  "js-exec": ["js-exec", "node"],
  yq: ["yq"],
  file: ["file"],
  xan: ["xan"],
  jq: ["jq"],
} as const;

const OPTIONAL_NAMES = new Set<string>(Object.values(OPTIONAL_SHELL_COMMANDS).flat());

/**
 * Shell syntax just-bash executes itself. These are not in
 * `getCommandNames()` (that list is external commands) but a script that
 * only uses them still belongs on the worker.
 */
export const WORKER_BUILTINS: readonly string[] = [
  ".",
  ":",
  "[",
  "alias",
  "break",
  "builtin",
  "cd",
  "command",
  "complete",
  "continue",
  "declare",
  "dirs",
  "eval",
  "exec",
  "exit",
  "export",
  "false",
  "getopts",
  "hash",
  "help",
  "history",
  "let",
  "local",
  "mapfile",
  "popd",
  "pushd",
  "pwd",
  "read",
  "readarray",
  "readonly",
  "return",
  "set",
  "shift",
  "shopt",
  "source",
  "test",
  "true",
  "type",
  "unalias",
  "unset",
  "wait",
];

/** Commands the worker shell registers itself, on top of just-bash. */
export const WORKER_HOST_COMMANDS = ["git", "assets", "artifacts"] as const;

export interface WorkerFeatureSelection {
  curl: boolean;
  jq: boolean;
  python: boolean;
  gh: boolean;
  /** `npm`, `npx`, `node`, `tsc`, and `biome` are one feature. */
  node: boolean;
}

export function selectFeatures(commands: CommandCustomization | undefined): WorkerFeatureSelection {
  const removed = new Set(commands?.remove ?? []);
  const override = commands?.override ?? {};
  return {
    curl: override.curl !== false && !removed.has("curl"),
    jq: override.jq !== false && !removed.has("jq"),
    python: override.python !== false && !removed.has("python") && !removed.has("python3"),
    gh: override.gh !== false && !removed.has("gh"),
    node:
      override.node !== false &&
      !removed.has("node") &&
      !removed.has("npm") &&
      !removed.has("npx"),
  };
}

/**
 * Command names the worker shell can run for this configuration.
 * `commands.worker` is applied after `remove`, so an explicit name wins.
 */
export function buildWorkerCommands(commands?: CommandCustomization): Set<string> {
  const features = selectFeatures(commands);
  const names = new Set<string>();
  for (const name of getCommandNames()) {
    if (!OPTIONAL_NAMES.has(name)) names.add(name);
  }
  for (const name of WORKER_BUILTINS) names.add(name);
  for (const name of WORKER_HOST_COMMANDS) names.add(name);
  if (features.curl) names.add("curl");
  if (features.jq) names.add("jq");
  if (features.python) {
    names.add("python");
    names.add("python3");
  }
  if (features.gh) names.add("gh");
  if (features.node) {
    names.add("node");
    names.add("npm");
    names.add("npx");
    names.add("tsc");
    names.add("tsc6");
    names.add("biome");
  }

  for (const name of commands?.remove ?? []) names.delete(name);
  for (const name of commands?.worker ?? []) names.add(name);
  return names;
}
