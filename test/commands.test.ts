import { describe, expect, it } from "vitest";

import { buildWorkerCommands } from "../src/commands.js";

describe("buildWorkerCommands", () => {
  it("includes the preconfigured tools and core text commands, and not container-only ones", () => {
    const names = buildWorkerCommands();
    for (const name of ["cat", "grep", "sed", "awk", "git", "curl", "jq", "python", "python3", "gh", "assets", "artifacts", "cd", "echo"]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const name of ["npm", "npx", "node", "tsc", "tsc6", "biome"]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const name of ["js-exec", "file", "yq", "xan", "sqlite3", "html-to-markdown", "sudo"]) {
      expect(names.has(name), name).toBe(false);
    }
  });

  it("drops npm, npx, and node together", () => {
    for (const removed of ["npm", "npx", "node"]) {
      const names = buildWorkerCommands({ remove: [removed] });
      expect(names.has("npm"), removed).toBe(false);
      expect(names.has("npx"), removed).toBe(false);
      expect(names.has("node"), removed).toBe(false);
      expect(names.has("tsc"), removed).toBe(false);
      expect(names.has("biome"), removed).toBe(false);
    }
  });

  it("removes a default feature, including both python names", () => {
    const names = buildWorkerCommands({ remove: ["python", "curl", "git"] });
    expect(names.has("python")).toBe(false);
    expect(names.has("python3")).toBe(false);
    expect(names.has("curl")).toBe(false);
    expect(names.has("git")).toBe(false);
    expect(names.has("jq")).toBe(true);
    expect(names.has("gh")).toBe(true);
  });

  it("lets an explicit worker name win over remove", () => {
    const names = buildWorkerCommands({ remove: ["cat"], worker: ["cat", "ffmpeg"] });
    expect(names.has("cat")).toBe(true);
    expect(names.has("ffmpeg")).toBe(true);
  });
});
