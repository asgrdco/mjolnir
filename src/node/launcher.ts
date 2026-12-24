/** Per-invocation worker entry. It imports the stable runtime and the script modules. */
export function buildLauncher(files: Array<{ moduleName: string; id: string }>): string {
  const imports = files.map((file, index) => `import { main as m${index} } from "./${file.moduleName}";`).join("\n");
  const pairs = files.map((file, index) => `${JSON.stringify(file.id)}: m${index}`).join(",\n");
  return `import { runWithModules } from "./runtime.js";
${imports}
const modules = { ${pairs} };
export default {
  async fetch(request) {
    const input = await request.json();
    const bridge = {
      async call(op, payload) {
        const response = await fetch(input.host, {
          method: "POST",
          body: JSON.stringify({ token: input.token, op, payload }),
        });
        return response.json();
      },
      async shell(command, options) {
        const response = await fetch(input.host, {
          method: "POST",
          body: JSON.stringify({ token: input.token, op: "shell", payload: { command, env: options?.env, cwd: options?.cwd } }),
        });
        return response.json();
      },
    };
    const result = await runWithModules(input, modules, bridge);
    return Response.json(result);
  },
};
`;
}
