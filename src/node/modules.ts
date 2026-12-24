import type { ShellModuleGroup } from "../types.js";
import { nodeCommandsSource } from "./generated/node-commands-source.js";

/** Module group that registers `npm`, `npx`, and `node` on the shell worker. */
export function nodeShellModuleGroup(): ShellModuleGroup {
  return {
    "node-commands.js": { js: nodeCommandsSource },
  };
}
