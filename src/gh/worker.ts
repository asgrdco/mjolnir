import { runtimeSources } from "./generated.js";
import { patchedWasmExec } from "./wasm-exec.js";

const SPECIFIERS: ReadonlyArray<readonly [string, string]> = [
  ["./run.js", "./gh-run.js"],
  ["./gofs.js", "./gh-gofs.js"],
  ["./memfs.js", "./gh-memfs.js"],
  ["./path.js", "./gh-path.js"],
  ["./command.js", "./gh-command.js"],
];

export const GH_WORKER_MAIN = "gh-worker.js";

/**
 * JavaScript modules for the on-demand `gh` Dynamic Worker.
 * `gh.wasm` is supplied separately as `{ wasm: ArrayBuffer }`.
 */
export function ghWorkerModules(wasmExecSource?: string): Record<string, { js: string }> {
  const patchedExec = patchedWasmExec(wasmExecSource);
  return {
    "gh-wasm-exec.js": { js: `${patchedExec}\nexport {};\n` },
    "gh-command.js": { js: rewriteSpecifiers(runtimeSources["command.js"] ?? "") },
    "gh-run.js": { js: rewriteSpecifiers(runtimeSources["run.js"] ?? "") },
    "gh-gofs.js": { js: rewriteSpecifiers(runtimeSources["gofs.js"] ?? "") },
    "gh-memfs.js": { js: rewriteSpecifiers(runtimeSources["memfs.js"] ?? "") },
    "gh-path.js": { js: rewriteSpecifiers(runtimeSources["path.js"] ?? "") },
    [GH_WORKER_MAIN]: { js: ghWorkerMainSource() },
  };
}

/** Fetch-backed store used by the `gh` worker. Shared with the workerd test. */
export function ghRemoteStoreSource(): string {
  return `
function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value || "");
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function remoteStore(host, token) {
  async function call(op, payload) {
    const response = await fetch(host, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, op, payload }),
    });
    const body = await response.json();
    if (body.error) {
      const error = new Error(body.message || body.error);
      error.code = body.error;
      throw error;
    }
    return body;
  }
  return {
    async stat(path) {
      return (await call("stat", { path })).stat;
    },
    async readdir(path) {
      return (await call("readdir", { path })).entries ?? [];
    },
    async readFile(path) {
      return base64ToBytes((await call("readFile", { path })).dataBase64);
    },
    async writeFile(path, data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      await call("writeFile", { path, dataBase64: bytesToBase64(bytes) });
    },
    async mkdir(path) {
      await call("mkdir", { path });
    },
    async unlink(path) {
      await call("unlink", { path });
    },
    async rmdir(path) {
      await call("rmdir", { path });
    },
    async rename(from, to) {
      await call("rename", { from, to });
    },
  };
}
`;
}

export function ghWorkerMainSource(): string {
  return `
import "./gh-wasm-exec.js";
import ghWasm from "./gh.wasm";
import { runGh } from "./gh-run.js";
${ghRemoteStoreSource()}
export default {
  async fetch(request) {
    try {
      if (!(ghWasm instanceof WebAssembly.Module)) {
        return Response.json({
          stdout: "",
          stderr: "gh: Worker Loader did not deliver gh.wasm as a compiled WebAssembly.Module\\n",
          exitCode: 1,
        });
      }
      const input = await request.json();
      const result = await runGh({
        args: input.args ?? [],
        env: input.env ?? {},
        cwd: input.cwd || "/",
        stdin: input.stdinBase64 ? base64ToBytes(input.stdinBase64) : new Uint8Array(),
        store: input.host && input.token ? remoteStore(input.host, input.token) : undefined,
        wasm: ghWasm,
      });
      return Response.json({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      });
    } catch (error) {
      return Response.json({
        stdout: "",
        stderr: "gh: " + (error && error.message ? error.message : String(error)) + "\\n",
        exitCode: 1,
      });
    }
  },
};
`;
}

function rewriteSpecifiers(source: string): string {
  let out = source;
  for (const [from, to] of SPECIFIERS) {
    out = out.replaceAll(`from "${from}"`, `from "${to}"`);
  }
  return out;
}
