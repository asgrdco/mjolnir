import { describe, expect, it } from "vitest";

import { bashTools, createBashTool, DEFAULT_BASH_TOOL_DESCRIPTION } from "../src/bash-tool.js";

describe("createBashTool", () => {
  it("returns an AI SDK bash tool that calls the workspace exec", async () => {
    const seen: string[] = [];
    const bash = createBashTool({
      async exec(command) {
        seen.push(command);
        return { stdout: "out\n", stderr: "err\n", exitCode: 0 };
      },
    });

    expect(bash.description).toBe(DEFAULT_BASH_TOOL_DESCRIPTION);
    expect(bash.description).toContain("stdout, stderr, and exitCode");
    expect(bash.inputSchema).toBeDefined();

    const result = await bash.execute!({ command: "jq ." }, {
      toolCallId: "call_1",
      messages: [],
      abortSignal: new AbortController().signal,
    });
    expect(result).toEqual({ stdout: "out\n", stderr: "err\n", exitCode: 0 });
    expect(seen).toEqual(["jq ."]);
  });

  it("plugs in as the bash entry of a tools object", () => {
    const tools = bashTools(
      { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
      { description: "custom" },
    );
    expect(Object.keys(tools)).toEqual(["bash"]);
    expect(tools.bash.description).toBe("custom");
  });
});
