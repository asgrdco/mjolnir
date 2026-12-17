/** Per-invocation worker entry. It imports the stable runtime and the script modules. */
export function buildLauncher(files: Array<{ moduleName: string; id: string }>): string {
  const imports = files.map((file, index) => `import { main as m${index} } from "./${file.moduleName}";`).join("\n");
  const pairs = files.map((file, index) => `${JSON.stringify(file.id)}: m${index}`).join(",\n");
  return `import { runWithModules } from "./runtime.js";
import { env } from "cloudflare:workers";
${imports}
const modules = { ${pairs} };
export default {
  async fetch(request) {
    const input = await request.json();
    const bridge = env.BRIDGE;
    const result = await runWithModules(input, modules, bridge);
    return Response.json(result);
  },
};
`;
}
