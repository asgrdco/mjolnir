import { wasmExecSource as defaultWasmExecSource } from "./generated.js";

export const WRITE_SYNC =
  "fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));";
export const WRITE_SYNC_PATCHED =
  "globalThis.fs.writeSync(fd, new Uint8Array(this._inst.exports.mem.buffer, p, n));";

/** Patch Go's wasm_exec.js so fd writes hit the fs object `runGh` installs. */
export function patchedWasmExec(source = defaultWasmExecSource): string {
  if (!source.includes(WRITE_SYNC)) {
    throw new Error(
      "mjolnir: wasm_exec.js does not contain the expected fs.writeSync call. " +
        "Pass gh.wasmExecSource from the Go toolchain that built gh.wasm.",
    );
  }
  return source.replace(WRITE_SYNC, WRITE_SYNC_PATCHED);
}
