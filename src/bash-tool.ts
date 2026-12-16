import { tool, type Tool } from "ai";
import { z } from "zod";

import type { BashToolOptions, MjolnirExecResult } from "./types.js";

export const DEFAULT_BASH_TOOL_DESCRIPTION = [
  "Run a bash command in the workspace. Files persist between commands.",
  "git, curl, jq, python, gh, and standard text tools run in-process.",
  "Other commands run in a Linux container on the same files.",
  "gh authenticates with GH_TOKEN, GITHUB_TOKEN, or GH_ENTERPRISE_TOKEN already in the environment. Do not put tokens in the command.",
  "Returns stdout, stderr, and exitCode.",
].join(" ");

export interface BashExecutor {
  exec(command: string): Promise<Pick<MjolnirExecResult, "stdout" | "stderr" | "exitCode">>;
}

/**
 * Vercel AI SDK tool with the same result shape as the `bash` tool from
 * the `bash-tool` package (`stdout`, `stderr`, `exitCode`). Pass it to
 * `generateText` or `streamText` as `tools: { bash }` or via
 * {@link bashTools}.
 */
export function createBashTool(executor: BashExecutor, options: BashToolOptions = {}): Tool {
  return tool({
    description: options.description ?? DEFAULT_BASH_TOOL_DESCRIPTION,
    inputSchema: z.object({
      command: z.string().describe("Bash command to run in the workspace"),
    }),
    execute: async ({ command }) => {
      const result = await executor.exec(command);
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    },
  });
}

/** `{ bash }` tool set for `generateText` / `streamText`. */
export function bashTools(
  executor: BashExecutor,
  options: BashToolOptions = {},
): { bash: Tool } {
  return { bash: createBashTool(executor, options) };
}
