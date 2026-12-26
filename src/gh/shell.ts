import { runtimeSources, wasmExecSource as defaultWasmExecSource } from "./generated.js";

import type { ShellModuleGroup } from "../types.js";

const SPECIFIERS: ReadonlyArray<readonly [string, string]> = [
  ["./run.js", "./gh-run.js"],
  ["./gofs.js", "./gh-gofs.js"],
  ["./memfs.js", "./gh-memfs.js"],
  ["./path.js", "./gh-path.js"],
  ["./command.js", "./gh-command.js"],
];

const WRITE_SYNC =
  "fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));";
const WRITE_SYNC_PATCHED =
  "globalThis.fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));";

export interface GhShellOptions {
  /** URL the Dynamic Worker fetches. The binary is not bundled. */
  wasmURL: string;
  /** Go `wasm_exec.js` that matches the compiler which produced the wasm. */
  wasmExecSource?: string;
  /**
   * When false, the shell subclass stays (so callers can still add
   * commands) but it does not register `gh`.
   */
  includeGh?: boolean;
  /**
   * When set, `npm`, `npx`, and `node` are registered beside `gh`.
   * `workerCommands` is the router's set, embedded so `npm run` can tell
   * a bin from a command that has to fall through to the container.
   */
  node?: {
    registry: string;
    workerCommands: readonly string[];
    biome?: false | { enabled?: boolean; globs?: string[]; changedOnly?: boolean };
  };
}

/**
 * Module group that registers `gh` on `WorkerShellBackend`.
 *
 * The backend always starts `shell.js`. This group keeps that class as
 * `shell-base.js` and supplies a subclass whose `extraCommands()` appends
 * `gh`. `mjolnir-user-commands.js` is the extension point: replace that
 * module to append more commands without dropping `gh`.
 *
 * Adapted from asgrdco/gh-cli `wasm/computer/src/shell.js`.
 */
export function ghShellModuleGroup(
  coreModules: ShellModuleGroup,
  options: GhShellOptions,
): ShellModuleGroup {
  const shellJs = coreModules["shell.js"]?.js;
  if (!shellJs) {
    throw new Error("mjolnir: core shell.js is missing. Pass SHELL_CORE_MODULES.");
  }
  const includeGh = options.includeGh !== false;
  if (includeGh && !options.wasmURL) {
    throw new Error("mjolnir: gh wasmURL is required");
  }
  const wasmExecSource = options.wasmExecSource ?? defaultWasmExecSource;
  if (includeGh && !wasmExecSource.includes(WRITE_SYNC)) {
    throw new Error(
      "mjolnir: wasm_exec.js does not contain the expected fs.writeSync call. " +
        "Pass gh.wasmExecSource from the Go toolchain that built gh.wasm.",
    );
  }

  const userHook = `
export function extraCommands() {
  return [];
}
`;

  const nodeImport = options.node ? `import { nodeCommands } from "./node-commands.js";\n` : "";
  const nodeSpread = options.node
    ? `...nodeCommands(this.env, ${JSON.stringify(options.node.workerCommands)}, ${JSON.stringify(options.node.registry)}, ${JSON.stringify(options.node.biome ?? {})}),`
    : "";
  const shell = includeGh
    ? `
import "./gh-wasm-exec.js";
import { ShellWorker as BaseShellWorker } from "./shell-base.js";
import { ghCommand } from "./gh-bootstrap.js";
import { extraCommands as userExtra } from "./mjolnir-user-commands.js";
${nodeImport}
export class ShellWorker extends BaseShellWorker {
  extraCommands(ws) {
    const extra = userExtra();
    return [ghCommand(), ${nodeSpread} ...(Array.isArray(extra) ? extra : [])];
  }
}
`
    : `
import { ShellWorker as BaseShellWorker } from "./shell-base.js";
import { extraCommands as userExtra } from "./mjolnir-user-commands.js";
${nodeImport}
export class ShellWorker extends BaseShellWorker {
  extraCommands(ws) {
    const extra = userExtra();
    return [${nodeSpread} ...(Array.isArray(extra) ? extra : [])];
  }
}
`;

  const group: Record<string, { js: string }> = {
    "shell-base.js": { js: shellJs },
    "shell.js": { js: shell },
    "mjolnir-user-commands.js": { js: userHook },
  };

  if (!includeGh) return group;

  const patchedExec = wasmExecSource.replace(WRITE_SYNC, WRITE_SYNC_PATCHED);
  const bootstrap = `
import { defineGhCommand } from "./gh-command.js";

const wasmURL = ${JSON.stringify(options.wasmURL)};
let wasmPromise;
function loadWasm() {
  if (!wasmPromise) {
    wasmPromise = fetch(wasmURL).then(async (response) => {
      if (!response.ok) {
        throw new Error("failed to fetch gh.wasm: " + response.status + " " + wasmURL);
      }
      return new Uint8Array(await response.arrayBuffer());
    });
  }
  return wasmPromise;
}

export function ghCommand() {
  return {
    name: "gh",
    async execute(args, ctx) {
      const wasm = await loadWasm();
      return defineGhCommand({ wasm }).execute(args, ctx);
    },
  };
}
`;

  return {
    ...group,
    "gh-wasm-exec.js": { js: `${patchedExec}\nexport {};\n` },
    "gh-bootstrap.js": { js: bootstrap },
    "gh-command.js": { js: rewriteSpecifiers(runtimeSources["command.js"] ?? "") },
    "gh-run.js": { js: rewriteSpecifiers(runtimeSources["run.js"] ?? "") },
    "gh-gofs.js": { js: rewriteSpecifiers(runtimeSources["gofs.js"] ?? "") },
    "gh-memfs.js": { js: rewriteSpecifiers(runtimeSources["memfs.js"] ?? "") },
    "gh-path.js": { js: rewriteSpecifiers(runtimeSources["path.js"] ?? "") },
  };
}

function rewriteSpecifiers(source: string): string {
  let out = source;
  for (const [from, to] of SPECIFIERS) {
    out = out.replaceAll(`from "${from}"`, `from "${to}"`);
  }
  return out;
}
