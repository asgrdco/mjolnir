/** Per-invocation worker entry for `tsc`. The compiler is a wrapped CommonJS module. */
export function buildTscLauncher(): string {
  return `import { runTscCompiler } from "./tsc-runtime.js";
import { main as compilerMain } from "./compiler.js";
export default {
  async fetch(request) {
    const input = await request.json();
    const result = await runTscCompiler({ ...input, compilerSource: "" }, compilerMain);
    return Response.json(result);
  },
};
`;
}
