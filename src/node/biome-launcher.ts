/** Per-invocation worker entry for Biome. WASM arrives as a precompiled Module. */
export function buildBiomeLauncher(): string {
  return `import wasmModule from "./biome_wasm_bg.wasm";
import * as bg from "./biome_wasm_bg.js";
import { runBiomeCommand } from "./biome-runtime.js";

export default {
  async fetch(request) {
    const input = await request.json();
    const instance = await WebAssembly.instantiate(wasmModule, { "./biome_wasm_bg.js": bg });
    bg.__wbg_set_wasm(instance.exports);
    if (typeof instance.exports.__wbindgen_start === "function") instance.exports.__wbindgen_start();
    const memoryBytes = instance.exports.memory ? instance.exports.memory.buffer.byteLength : 0;
    const files = (input.files || []).map((file) => ({
      path: file.path,
      content: decode(file.dataBase64),
    }));
    try {
      const result = runBiomeCommand(bg, { ...input, files }, memoryBytes);
      return Response.json(result);
    } catch (error) {
      return Response.json(
        {
          stdout: "",
          stderr: "biome: " + (error instanceof Error ? error.message : error) + "\\n",
          exitCode: 1,
          writes: [],
          memoryBytes,
        },
        { status: 500 },
      );
    }
  },
};

function decode(dataBase64) {
  const binary = atob(dataBase64 || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
`;
}
