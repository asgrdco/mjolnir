export interface BiomeWasmApi {
  MemoryFileSystem: new () => {
    insert(path: string, data: Uint8Array): void;
    remove(path: string): void;
    free?(): void;
  };
  Workspace: {
    withFileSystem(fs: unknown): BiomeWorkspace;
  };
}

export interface BiomeWorkspace {
  openProject(params: { path: string; openUninitialized: boolean }): { projectKey: number };
  updateSettings(params: {
    projectKey: number;
    configuration: Record<string, unknown>;
    workspaceDirectory?: string;
  }): unknown;
  scanProject(params: {
    projectKey: number;
    force: boolean;
    watch: boolean;
    scanKind: unknown;
  }): unknown;
  openFile(params: {
    projectKey: number;
    path: string;
    content: { type: "fromClient"; content: string; version: number };
  }): { diagnostics?: BiomeDiagnostic[] };
  formatFile(params: { projectKey: number; path: string }): { code: string };
  changeFile(params: { projectKey: number; path: string; content: string; version: number }): unknown;
  isPathIgnored(params: {
    projectKey: number;
    path: string;
    features: string[];
    ignoreKind: "path" | "ancestors";
  }): boolean;
  fileFeatures(params: {
    projectKey: number;
    path: string;
    features: string[];
    ignoreKind: "path" | "ancestors";
  }): { featuresSupported: Record<string, string> };
  pullDiagnostics(params: {
    projectKey: number;
    path: string;
    categories: string[];
  }): { diagnostics: BiomeDiagnostic[]; errors: number; warnings: number };
  fixFile(params: {
    projectKey: number;
    path: string;
    fixFileMode: "safeFixes" | "safeAndUnsafeFixes";
    shouldFormat: boolean;
    ruleCategories: string[];
  }): { code: string; errors: number };
  getFileContent(params: { projectKey: number; path: string }): string;
  free?(): void;
}

export interface BiomeDiagnostic {
  category?: string;
  description?: string;
  message?: unknown;
  severity?: string;
  location?: { path?: { file?: string }; span?: [number, number] };
}

export interface BiomeRunInput {
  command: "format" | "lint" | "check" | "ci" | "init" | "version" | "help";
  write: boolean;
  unsafe: boolean;
  cwd: string;
  version: string;
  files: Array<{ path: string; content: string }>;
  targets: string[];
  configuration: Record<string, unknown>;
  configPath: string | null;
}

export interface BiomeRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  writes: Array<{ path: string; content: string }>;
  memoryBytes: number;
}

const INIT_CONFIG = `{
  "$schema": "https://biomejs.dev/schemas/2.6.12/schema.json",
  "vcs": { "enabled": false, "clientKind": "git", "useIgnoreFile": false },
  "files": { "ignoreUnknown": false },
  "formatter": { "enabled": true, "indentStyle": "tab" },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "javascript": { "formatter": { "quoteStyle": "double" } }
}
`;

/**
 * Run one Biome CLI command against an in-memory snapshot.
 * The WASM module is already instantiated by the caller.
 */
export function runBiomeCommand(api: BiomeWasmApi, input: BiomeRunInput, memoryBytes = 0): BiomeRunResult {
  if (input.command === "version") {
    return { stdout: `Version: ${input.version}\n`, stderr: "", exitCode: 0, writes: [], memoryBytes };
  }
  if (input.command === "help") {
    return {
      stdout: "Usage: biome <format|lint|check|ci|init> [--write] [--unsafe] [paths]\n",
      stderr: "",
      exitCode: 0,
      writes: [],
      memoryBytes,
    };
  }
  if (input.command === "init") {
    if (input.configPath) {
      return { stdout: "", stderr: "biome.json already exists\n", exitCode: 1, writes: [], memoryBytes };
    }
    const path = `${input.cwd.replace(/\/$/, "")}/biome.json`;
    return {
      stdout: `Created ${path}\n`,
      stderr: "",
      exitCode: 0,
      writes: [{ path, content: INIT_CONFIG }],
      memoryBytes,
    };
  }

  const fs = new api.MemoryFileSystem();
  const workspace = api.Workspace.withFileSystem(fs);
  const encoder = new TextEncoder();
  for (const file of input.files) {
    fs.insert(file.path, encoder.encode(file.content));
  }
  const opened = workspace.openProject({ path: input.cwd, openUninitialized: true });
  workspace.updateSettings({
    projectKey: opened.projectKey,
    workspaceDirectory: input.cwd,
    configuration: input.configuration ?? {},
  });
  workspace.scanProject({
    projectKey: opened.projectKey,
    force: true,
    watch: false,
    scanKind: {
      targetedKnownFiles: {
        descendFromTargets: true,
        targetPaths: input.targets.length ? input.targets : [input.cwd],
      },
    },
  });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  let errors = 0;
  let warnings = 0;
  let changed = 0;

  const processed: string[] = [];
  for (const path of input.targets) {
    const file = input.files.find((item) => item.path === path);
    if (!file) continue;
    if (!fileIsActive(workspace, opened.projectKey, path, input.command)) continue;
    processed.push(path);
    try {
      workspace.openFile({
        projectKey: opened.projectKey,
        path,
        content: { type: "fromClient", content: file.content, version: 0 },
      });

      if (input.command === "format") {
        const formatted = workspace.formatFile({ projectKey: opened.projectKey, path });
        if (formatted.code !== file.content) {
          changed += 1;
          if (input.write) writes.push({ path, content: formatted.code });
          else stderr.push(`${path} format ━━━━━━━━━━\n  × File content differs from formatting output.\n`);
        }
        continue;
      }

      const lint = input.command === "lint" || input.command === "check" || input.command === "ci";
      const format = input.command === "check" || input.command === "ci" || (input.command === "lint" && input.write);
      let source = file.content;
      if (input.write && (input.command === "lint" || input.command === "check")) {
        const fixed = workspace.fixFile({
          projectKey: opened.projectKey,
          path,
          fixFileMode: input.unsafe ? "safeAndUnsafeFixes" : "safeFixes",
          shouldFormat: input.command === "check",
          ruleCategories: ["syntax", "lint"],
        });
        if (fixed.code !== file.content) {
          writes.push({ path, content: fixed.code });
          workspace.changeFile({ projectKey: opened.projectKey, path, content: fixed.code, version: 1 });
          source = fixed.code;
        }
      } else if (format && input.command !== "lint") {
        const formatted = workspace.formatFile({ projectKey: opened.projectKey, path });
        if (formatted.code !== file.content) {
          changed += 1;
          stderr.push(`${path} format ━━━━━━━━━━\n  × File content differs from formatting output.\n`);
        }
      }

      if (lint) {
        const pulled = workspace.pullDiagnostics({
          projectKey: opened.projectKey,
          path,
          categories: ["syntax", "lint"],
        });
        errors += pulled.errors;
        warnings += pulled.warnings;
        for (const diagnostic of pulled.diagnostics) {
          stderr.push(formatDiagnostic(path, diagnostic, source));
        }
      }
    } catch (error) {
      errors += 1;
      const pulled = safeDiagnostics(workspace, opened.projectKey, path);
      if (pulled) {
        errors += Math.max(0, pulled.errors - 1);
        warnings += pulled.warnings;
        for (const diagnostic of pulled.diagnostics) {
          stderr.push(formatDiagnostic(path, diagnostic, file.content));
        }
      } else {
        stderr.push(`${path}: ${error instanceof Error ? error.message : error}\n`);
      }
    }
  }

  const checked = processed.length;
  stdout.push(`Checked ${checked} file${checked === 1 ? "" : "s"}`);
  if (changed) stdout.push(`; ${changed} needed formatting`);
  if (errors) stdout.push(`; ${errors} error${errors === 1 ? "" : "s"}`);
  if (warnings) stdout.push(`; ${warnings} warning${warnings === 1 ? "" : "s"}`);
  stdout.push("\n");

  let exitCode = 0;
  if (input.command === "format" && changed && !input.write) exitCode = 1;
  if ((input.command === "lint" || input.command === "check" || input.command === "ci") && errors) exitCode = 1;
  if ((input.command === "check" || input.command === "ci") && changed) exitCode = 1;

  return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode, writes, memoryBytes };
}

function fileIsActive(
  workspace: BiomeWorkspace,
  projectKey: number,
  path: string,
  command: BiomeRunInput["command"],
): boolean {
  const features = command === "format" ? ["format"] : command === "lint" ? ["lint"] : ["format", "lint"];
  try {
    if (workspace.isPathIgnored({ projectKey, path, features: [], ignoreKind: "ancestors" })) return false;
    const support = workspace.fileFeatures({ projectKey, path, features, ignoreKind: "ancestors" }).featuresSupported;
    return features.some((feature) => support[feature] === "supported");
  } catch {
    return true;
  }
}

function safeDiagnostics(
  workspace: BiomeWorkspace,
  projectKey: number,
  path: string,
): { diagnostics: BiomeDiagnostic[]; errors: number; warnings: number } | null {
  try {
    return workspace.pullDiagnostics({ projectKey, path, categories: ["syntax", "lint"] });
  } catch {
    return null;
  }
}

function formatDiagnostic(path: string, diagnostic: BiomeDiagnostic, source: string): string {
  const span = diagnostic.location?.span;
  const loc = span ? offsetToLine(source, span[0] ?? 0) : { line: 1, column: 1 };
  const message = diagnosticText(diagnostic);
  const severity = diagnostic.severity ?? "error";
  const category = diagnostic.category ?? "lint";
  return `${path}:${loc.line}:${loc.column} ${category} ${severity} ━━━━━━━━━━\n  × ${message}\n`;
}

function diagnosticText(diagnostic: BiomeDiagnostic): string {
  if (typeof diagnostic.description === "string" && diagnostic.description) return diagnostic.description;
  if (typeof diagnostic.message === "string") return diagnostic.message;
  if (Array.isArray(diagnostic.message)) {
    return diagnostic.message
      .map((part) => (part && typeof part === "object" && "content" in part ? String((part as { content: string }).content) : ""))
      .join("");
  }
  return "diagnostic";
}

function offsetToLine(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < source.length && i < offset; i += 1) {
    if (source[i] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}
