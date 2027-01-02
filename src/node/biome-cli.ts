export type BiomeCommandName = "format" | "lint" | "check" | "ci" | "init" | "version" | "help";

export interface ParsedBiomeArgs {
  command: BiomeCommandName | null;
  paths: string[];
  write: boolean;
  unsafe: boolean;
  version: boolean;
  help: boolean;
  /** Flag or subcommand the worker cannot run. */
  unsupported: string | null;
}

const UNSUPPORTED_COMMANDS = new Set([
  "start",
  "stop",
  "lsp-proxy",
  "migrate",
  "rage",
  "explain",
  "search",
  "upgrade",
  "clean",
]);

const UNSUPPORTED_FLAGS = new Set([
  "--watch",
  "--staged",
  "--changed",
  "--since",
  "--daemon",
]);

const COMMANDS = new Set(["format", "lint", "check", "ci", "init"]);

/**
 * Parse a Biome CLI invocation. Unknown flags and VCS / daemon modes are
 * marked unsupported so the caller can fall back to the container.
 */
export function parseBiomeArgs(args: readonly string[]): ParsedBiomeArgs {
  const parsed: ParsedBiomeArgs = {
    command: null,
    paths: [],
    write: false,
    unsafe: false,
    version: false,
    help: false,
    unsupported: null,
  };
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "-V" || arg === "--version") {
      parsed.version = true;
      continue;
    }
    if (arg === "--write") {
      parsed.write = true;
      continue;
    }
    if (arg === "--unsafe") {
      parsed.unsafe = true;
      continue;
    }
    if (UNSUPPORTED_FLAGS.has(arg) || arg.startsWith("--since=") || arg.startsWith("--watch")) {
      parsed.unsupported = arg;
      return parsed;
    }
    if (arg.startsWith("-")) {
      parsed.unsupported = arg;
      return parsed;
    }
    positionals.push(arg);
  }
  if (parsed.version && !positionals.length) {
    parsed.command = "version";
    return parsed;
  }
  if (parsed.help && !positionals.length) {
    parsed.command = "help";
    return parsed;
  }
  const first = positionals[0];
  if (!first) {
    parsed.command = parsed.help ? "help" : parsed.version ? "version" : null;
    if (!parsed.command) parsed.unsupported = "missing-command";
    return parsed;
  }
  if (UNSUPPORTED_COMMANDS.has(first)) {
    parsed.unsupported = first;
    return parsed;
  }
  if (!COMMANDS.has(first)) {
    parsed.unsupported = first;
    return parsed;
  }
  parsed.command = first as BiomeCommandName;
  parsed.paths = positionals.slice(1);
  if (parsed.command === "ci" && parsed.write) {
    parsed.unsupported = "--write";
  }
  return parsed;
}

export function unsupportedBiomeReason(args: readonly string[]): string | null {
  return parseBiomeArgs(args).unsupported;
}
