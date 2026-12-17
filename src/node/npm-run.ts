import type { RouteDecision } from "../types.js";
import { NPM_VERSION, NODE_VERSION } from "./limits.js";
import { quoteSh } from "./paths.js";

export interface ScriptResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface BinScript {
  /** Absolute path of the file the bin should execute. */
  path: string;
  kind: "node" | "shell";
}

/**
 * Rewrite a command-position bin (`left-pad`, `eslint`) to `node <script>`.
 * just-bash runs registered commands, not files on PATH, and its function
 * names cannot contain the hyphens npm bins use.
 */
export function rewriteBinCommands(script: string, bins: ReadonlyMap<string, BinScript>): string {
  const out: string[] = [];
  let i = 0;
  let expectCommand = true;
  while (i < script.length) {
    const ch = script[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r") {
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
      out.push(ch);
      expectCommand = true;
      i += 1;
      continue;
    }
    const start = i;
    let word = "";
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i += 1;
      while (i < script.length && script[i] !== quote) {
        word += script[i];
        i += 1;
      }
      if (script[i] === quote) i += 1;
    } else {
      while (i < script.length) {
        const next = script[i] ?? "";
        if (next === " " || next === "\t" || next === "\n" || next === "\r" || next === ";" || next === "|" || next === "&") break;
        word += next;
        i += 1;
      }
    }
    const bin = expectCommand ? bins.get(word) : undefined;
    if (bin) out.push(`${bin.kind === "shell" ? "sh" : "node"} ${quoteSh(bin.path)}`);
    else out.push(script.slice(start, i));
    expectCommand = false;
  }
  return out.join("");
}

/**
 * Run a package.json script.
 *
 * Bins are rewritten to `node` / `sh` before the script goes back through
 * the shell. If any command is still outside the worker set, the original
 * script is handed to the router with the container forced.
 */
export async function routeScript(options: {
  script: string;
  cwd: string;
  env: Record<string, string>;
  bins: ReadonlyMap<string, BinScript>;
  decide: (script: string) => Promise<Pick<RouteDecision, "target" | "reason" | "unsupported">> | Pick<RouteDecision, "target" | "reason" | "unsupported">;
  execWorker: (script: string, env: Record<string, string>) => Promise<ScriptResult>;
  execContainer: (script: string, env: Record<string, string>) => Promise<ScriptResult>;
}): Promise<ScriptResult> {
  const decision = await options.decide(options.script);
  const blocked = decision.unsupported.filter((name) => !options.bins.has(name));
  if (decision.reason === "parse-error" || decision.reason === "dynamic-command" || blocked.length > 0) {
    return options.execContainer(options.script, options.env);
  }
  return options.execWorker(rewriteBinCommands(options.script, options.bins), options.env);
}

export function npmLifecycleEnv(options: {
  base: Record<string, string>;
  cwd: string;
  event: string;
  script: string;
  name?: string;
  version?: string;
  binDir: string;
}): Record<string, string> {
  const previous = options.base.PATH || options.base.Path || "";
  return {
    ...options.base,
    PATH: previous ? `${options.binDir}:${previous}` : options.binDir,
    npm_lifecycle_event: options.event,
    npm_lifecycle_script: options.script,
    npm_package_name: options.name ?? "",
    npm_package_version: options.version ?? "",
    npm_package_json: `${options.cwd}/package.json`,
    npm_config_user_agent: `npm/${NPM_VERSION} node/v${NODE_VERSION} linux x64`,
    npm_execpath: "npm",
    npm_node_execpath: "node",
    INIT_CWD: options.cwd,
  };
}

export function scriptHeader(name: string | undefined, version: string | undefined, event: string, script: string): string {
  const label = name ? `${name}${version ? `@${version}` : ""}` : "package";
  return `\n> ${label} ${event}\n> ${script}\n\n`;
}
