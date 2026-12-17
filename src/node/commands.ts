import { RpcTarget } from "cloudflare:workers";

import { applyOps } from "./apply.js";
import { bundleGraph } from "./bundle.js";
import type { HostFs } from "./host-fs.js";
import { NPM_VERSION, NODE_VERSION } from "./limits.js";
import { emptyManifest, manifestFilePath, type MountManifest } from "./manifest.js";
import { npmCi } from "./npm-ci.js";
import { npmLifecycleEnv, routeScript, scriptHeader, type BinScript } from "./npm-run.js";
import { normalizeAbs, posix } from "./paths.js";
import { parseIntegrity } from "./integrity.js";
import { ensurePackage, parseSpec, type FetchLike } from "./registry.js";
import { readPackageFile } from "./r2.js";
import { buildLauncher } from "./launcher.js";
import { createLiveFs, type LiveResponse } from "./live-fs.js";
import { DEFAULT_NODE_BACKEND, type NodeFsBackend } from "./limits.js";
import type { QuickJsRunInput, QuickJsRunResult } from "./quickjs-run.js";
import type { RunInput, RunResult } from "./runtime.js";
import { buildSnapshot, createReader } from "./snapshot.js";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandCtx {
  fs: HostFs;
  cwd: string;
  env: Map<string, string> | Record<string, string>;
  stdin?: string | Uint8Array;
  exec?: (
    command: string,
    options: { cwd: string; env?: Record<string, string> },
  ) => Promise<CommandResult>;
}

export interface MjolnirNodeBinding {
  decide(command: string): Promise<{
    target: "worker" | "container";
    reason: "worker" | "unsupported-command" | "dynamic-command" | "parse-error";
    unsupported: readonly string[];
  }>;
  exec(command: string, options: { cwd?: string; env?: Record<string, string>; backend?: string }): Promise<CommandResult>;
  runNode(request: { modules: Record<string, string>; input: RunInput; bridge?: unknown }): Promise<RunResult>;
  runQuickJs(request: { input: QuickJsRunInput; bridge: unknown }): Promise<QuickJsRunResult>;
  setManifest(manifest: MountManifest): Promise<void>;
}

export interface NodeDeps {
  env: { PACKAGES: import("./r2.js").PackageBucket; MJOLNIR: MjolnirNodeBinding };
  registry: string;
  runnerSource: string;
  fetch?: FetchLike;
  workerCommands: ReadonlySet<string>;
  /** `snapshot` compiles the script for V8. `quickjs` runs it with live sync fs. */
  backend?: NodeFsBackend;
}

const NPM_HELP = `usage: npm ci
       npm run <script> [-- <args>]
       npm test
       npm start
       npx <bin> [args]

npm ci reads package-lock.json and fills the shared R2 package cache.
It does not copy packages into the workspace and it does not run install scripts.
npm run sends the script through the shell router, so a command outside the
worker set still runs on the container.
`;

const NODE_HELP = `node v${NODE_VERSION} (dynamic worker, linux-x64)
usage: node -e <code>
       node -p <expr>
       node <script.js> [args]
       node -   (read the script from stdin)

Scripts are compiled as Dynamic Worker modules. fs reads and writes the
workspace. Paths inside the package mount are read-only (EROFS).
`;

export async function npmCommand(args: string[], ctx: CommandCtx, deps: NodeDeps): Promise<CommandResult> {
  try {
    const parsed = parseNpm(args);
    if (parsed.version) return ok(`${NPM_VERSION}\n`);
    if (parsed.help || !parsed.command || parsed.command === "help") return ok(NPM_HELP);
    if (parsed.command === "ci") return runCi(ctx, deps, parsed.omitDev);
    if (parsed.command === "run" || parsed.command === "run-script") {
      if (!parsed.script) return fail("npm run: missing script name\n");
      return runNpmScript(ctx, deps, parsed.script, parsed.forward);
    }
    if (parsed.command === "test" || parsed.command === "t" || parsed.command === "tst") {
      return runNpmScript(ctx, deps, "test", parsed.forward);
    }
    if (parsed.command === "start") return runNpmScript(ctx, deps, "start", parsed.forward);
    if (parsed.command === "exec") return npxCommand(parsed.forward, ctx, deps);
    return fail(
      `npm ${parsed.command} is not implemented on the worker. ` +
        `Pass exec(..., { backend: "container" }) or remove npm to use the container's npm.\n`,
    );
  } catch (error) {
    return fail(`npm ERR! ${error instanceof Error ? error.message : error}\n`);
  }
}

export async function npxCommand(args: string[], ctx: CommandCtx, deps: NodeDeps): Promise<CommandResult> {
  try {
    const positionals = args.filter((arg) => arg !== "-y" && arg !== "--yes" && arg !== "--no-install");
    const noInstall = args.includes("--no-install");
    const spec = positionals[0];
    if (!spec || spec === "-h" || spec === "--help") {
      return ok("usage: npx [-y] <bin-or-package>[@version] [args]\n");
    }
    const rest = positionals.slice(1);
    const manifest = await findManifest(ctx.fs, ctx.cwd);
    const bins = await collectBins(ctx.fs, manifest, ctx.cwd);
    const parsed = spec.includes("/") || spec.startsWith("@") ? parseSpec(spec) : { name: spec, version: "" };
    const local = bins.get(parsed.version ? "" : spec);
    if (local && !parsed.version) {
      return execBin(ctx, deps, local, rest);
    }
    if (noInstall) return fail(`npx: ${spec} is not installed and --no-install was set\n`);
    const cached = await ensurePackage(deps.env.PACKAGES, deps.registry, parsed.name, parsed.version, deps.fetch ?? fetch);
    const binNames = Object.keys(cached.meta.bins ?? {});
    const binName = binNames.includes(parsed.name) ? parsed.name : (binNames[0] ?? parsed.name.split("/").pop() ?? parsed.name);
    const binPath = cached.meta.bins?.[binName];
    if (!binPath) return fail(`npx: ${parsed.name}@${cached.version} has no bin\n`);
    const folder = parseIntegrity(cached.integrity).hex;
    const script = posix.join("/mjolnir/packages", folder, binPath);
    return runNode(ctx, deps, {
      filename: script,
      source: await readCached(deps, cached.integrity, binPath),
      argv: ["node", script, ...rest],
      extraManifest: {
        version: 1,
        roots: [
          {
            dir: "/mjolnir/packages",
            entries: [
              {
                path: folder,
                integrity: cached.integrity,
                bins: cached.meta.bins,
                name: parsed.name,
                version: cached.version,
              },
            ],
          },
        ],
      },
    });
  } catch (error) {
    return fail(`npx: ${error instanceof Error ? error.message : error}\n`);
  }
}

export async function nodeCommand(args: string[], ctx: CommandCtx, deps: NodeDeps): Promise<CommandResult> {
  try {
    const parsed = parseNode(args);
    if (parsed.kind === "version") return ok(`v${NODE_VERSION}\n`);
    if (parsed.kind === "help") return ok(NODE_HELP);
    if (parsed.kind === "repl") {
      return ok(`v${NODE_VERSION}\nnode: this worker has no interactive REPL. Use node -e or node script.js\n`);
    }
    if (parsed.kind === "error") return fail(`node: ${parsed.message}\n`);
    let source = parsed.source ?? "";
    let filename = parsed.filename;
    if (parsed.kind === "eval") filename = posix.join(ctx.cwd, "[eval].js");
    if (parsed.kind === "file") {
      const full = ctx.fs.resolvePath(ctx.cwd, parsed.file);
      const manifest = await findManifest(ctx.fs, ctx.cwd);
      const bytes = await createReader(ctx.fs, deps.env.PACKAGES, manifest).read(full);
      if (!bytes) return fail(`node: cannot find ${full}\n`);
      source = new TextDecoder().decode(bytes);
      filename = full;
    }
    if (parsed.kind === "stdin") {
      source = stdinText(ctx.stdin);
      filename = posix.join(ctx.cwd, "[stdin].js");
    }
    if (parsed.print) source = `const __value = (${source});\nif (__value !== undefined) console.log(__value);\n`;
    return runNode(ctx, deps, {
      filename,
      source,
      argv: ["node", ...parsed.argv],
      execArgv: parsed.execArgv,
    });
  } catch (error) {
    return fail(`node: ${error instanceof Error ? error.message : error}\n`);
  }
}

interface NodeLaunch {
  filename: string;
  source: string;
  argv: string[];
  execArgv?: string[];
  extraManifest?: MountManifest;
}

async function runNode(ctx: CommandCtx, deps: NodeDeps, launch: NodeLaunch): Promise<CommandResult> {
  const manifest = mergeManifest(await findManifest(ctx.fs, ctx.cwd), launch.extraManifest);
  if ((deps.backend ?? DEFAULT_NODE_BACKEND) === "quickjs") {
    const live = createLiveFs({
      fs: ctx.fs,
      bucket: deps.env.PACKAGES,
      manifest,
      shell: async (command, env) => {
        const result = await routeCommand(command, ctx, deps, env);
        return result;
      },
    });
    const bridge = new QuickJsBridge(live);
    return deps.env.MJOLNIR.runQuickJs({
      input: {
        filename: launch.filename,
        source: launch.source,
        cwd: ctx.cwd,
        argv: launch.argv,
        env: withBinPath(envRecord(ctx.env), manifest, ctx.cwd),
      },
      bridge,
    });
  }
  const reader = createReader(ctx.fs, deps.env.PACKAGES, manifest);
  const graph = await bundleGraph(reader, { filename: launch.filename, source: launch.source });
  const snapshot = await buildSnapshot(ctx.fs, deps.env.PACKAGES, manifest, ctx.cwd);
  const files = graph.modules.map((mod, index) => ({
    moduleName: `u${index}.js`,
    id: mod.id,
    source: mod.source,
  }));
  const modules: Record<string, string> = {
    "runtime.js": deps.runnerSource,
    "run.js": buildLauncher(files),
  };
  for (const file of files) modules[file.moduleName] = file.source;
  const bridge = new NodeBridge(ctx, deps, manifest);
  const input: RunInput = {
    filename: launch.filename,
    entryId: graph.entryId,
    argv: launch.argv,
    execArgv: launch.execArgv ?? [],
    cwd: ctx.cwd,
    env: withBinPath(envRecord(ctx.env), manifest, ctx.cwd),
    stdin: stdinText(ctx.stdin),
    snapshot: snapshot.nodes,
    readonlyPrefixes: snapshot.readonlyPrefixes,
    resolutions: graph.resolutions,
  };
  const result = await deps.env.MJOLNIR.runNode({ modules, input, bridge });
  await applyOps(ctx.fs, result.ops);
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}

class QuickJsBridge extends RpcTarget {
  constructor(private readonly live: { call(op: string, payload: Record<string, unknown>): Promise<LiveResponse> }) {
    super();
  }

  call(op: string, payload: Record<string, unknown>): Promise<LiveResponse> {
    return this.live.call(op, payload);
  }
}

class NodeBridge extends RpcTarget {
  constructor(
    private readonly ctx: CommandCtx,
    private readonly deps: NodeDeps,
    private readonly manifest: MountManifest,
  ) {
    super();
  }

  async readFile(path: string): Promise<Uint8Array | null> {
    return createReader(this.ctx.fs, this.deps.env.PACKAGES, this.manifest).read(path);
  }

  async shell(command: string, options: { cwd?: string; env?: Record<string, string> } = {}) {
    return routeCommand(command, { ...this.ctx, cwd: options.cwd ?? this.ctx.cwd }, this.deps, options.env);
  }
}

async function runCi(ctx: CommandCtx, deps: NodeDeps, omitDev: boolean): Promise<CommandResult> {
  const current = await findManifest(ctx.fs, ctx.cwd);
  const result = await npmCi({
    fs: ctx.fs,
    bucket: deps.env.PACKAGES,
    cwd: ctx.cwd,
    fetch: deps.fetch,
    omitDev,
    manifest: current,
  });
  await deps.env.MJOLNIR.setManifest(result.manifest);
  const warnings = result.warnings.length ? `${result.warnings.map((line) => `npm WARN ${line}`).join("\n")}\n` : "";
  return ok(`${warnings}added ${result.added} packages\n`);
}

async function runNpmScript(ctx: CommandCtx, deps: NodeDeps, event: string, forward: string[]): Promise<CommandResult> {
  const packagePath = ctx.fs.resolvePath(ctx.cwd, "package.json");
  if (!(await ctx.fs.exists(packagePath))) return fail("npm ERR! could not read package.json\n");
  const pkg = JSON.parse(await ctx.fs.readFile(packagePath)) as {
    name?: string;
    version?: string;
    scripts?: Record<string, string>;
  };
  const script = pkg.scripts?.[event];
  if (!script) return fail(`npm ERR! Missing script: "${event}"\n`);
  const body = forward.length ? `${script} ${forward.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ")}` : script;
  const manifest = await findManifest(ctx.fs, ctx.cwd);
  const bins = await collectBins(ctx.fs, manifest, ctx.cwd);
  const env = npmLifecycleEnv({
    base: envRecord(ctx.env),
    cwd: ctx.cwd,
    event,
    script: body,
    name: pkg.name,
    version: pkg.version,
    binDir: posix.join(projectDir(manifest, ctx.cwd), "node_modules/.bin"),
  });
  const header = scriptHeader(pkg.name, pkg.version, event, body);
  const result = await routeScript({
    script: body,
    cwd: ctx.cwd,
    env,
    bins,
    decide: (command) => deps.env.MJOLNIR.decide(command),
    execWorker: async (command, childEnv) => {
      if (!ctx.exec) return fail("npm ERR! this shell cannot run a nested script\n");
      return ctx.exec(command, { cwd: ctx.cwd, env: childEnv });
    },
    execContainer: (command, childEnv) => deps.env.MJOLNIR.exec(command, { cwd: ctx.cwd, env: childEnv, backend: "container" }),
  });
  return { stdout: header + result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}

async function routeCommand(command: string, ctx: CommandCtx, deps: NodeDeps, env: Record<string, string> | undefined): Promise<CommandResult> {
  const manifest = await findManifest(ctx.fs, ctx.cwd);
  const bins = await collectBins(ctx.fs, manifest, ctx.cwd);
  const childEnv = env ?? envRecord(ctx.env);
  return routeScript({
    script: command,
    cwd: ctx.cwd,
    env: childEnv,
    bins,
    decide: (script) => deps.env.MJOLNIR.decide(script),
    execWorker: async (script, nextEnv) => {
      if (!ctx.exec) return fail("node: child_process cannot re-enter the shell\n");
      return ctx.exec(script, { cwd: ctx.cwd, env: nextEnv });
    },
    execContainer: (script, nextEnv) => deps.env.MJOLNIR.exec(script, { cwd: ctx.cwd, env: nextEnv, backend: "container" }),
  });
}

async function execBin(ctx: CommandCtx, deps: NodeDeps, bin: BinScript, args: string[]): Promise<CommandResult> {
  const command = bin.kind === "shell" ? "sh" : "node";
  const line = [command, `'${bin.path.replaceAll("'", `'\\''`)}'`, ...args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`)].join(" ");
  if (!ctx.exec) return runNode(ctx, deps, { filename: bin.path, source: await ctx.fs.readFile(bin.path), argv: ["node", bin.path, ...args] });
  return ctx.exec(line, { cwd: ctx.cwd, env: envRecord(ctx.env) });
}

async function collectBins(fs: HostFs, manifest: MountManifest, cwd: string): Promise<Map<string, BinScript>> {
  const bins = new Map<string, BinScript>();
  const root = manifest.roots.find((item) => cwd === item.dir || cwd.startsWith(`${item.dir}/`));
  if (!root) return bins;
  for (const entry of root.entries) {
    if (!entry.bins) continue;
    for (const [name, rel] of Object.entries(entry.bins)) {
      const target = posix.join(root.dir, entry.path, rel);
      let kind: BinScript["kind"] = "node";
      try {
        if (await fs.exists(target)) {
          const text = await fs.readFile(target);
          if (text.startsWith("#!") && /sh|bash/.test(text.slice(0, text.indexOf("\n")))) kind = "shell";
        }
      } catch {
        kind = rel.endsWith(".sh") ? "shell" : "node";
      }
      bins.set(name, { path: target, kind });
    }
  }
  return bins;
}

async function findManifest(fs: HostFs, cwd: string): Promise<MountManifest> {
  let dir = normalizeAbs(cwd);
  for (;;) {
    const file = manifestFilePath(dir);
    if (await fs.exists(file)) {
      try {
        return JSON.parse(await fs.readFile(file)) as MountManifest;
      } catch {
        return emptyManifest();
      }
    }
    const parent = posix.dirname(dir);
    if (parent === dir) return emptyManifest();
    dir = parent;
  }
}

function mergeManifest(base: MountManifest, extra: MountManifest | undefined): MountManifest {
  if (!extra) return base;
  return { version: 1, roots: [...base.roots, ...extra.roots] };
}

function projectDir(manifest: MountManifest, cwd: string): string {
  const root = manifest.roots.find((item) => cwd === item.dir || cwd.startsWith(`${item.dir}/`));
  return root?.dir ?? cwd;
}

function withBinPath(env: Record<string, string>, manifest: MountManifest, cwd: string): Record<string, string> {
  const binDir = posix.join(projectDir(manifest, cwd), "node_modules/.bin");
  const previous = env.PATH || env.Path || "";
  return { ...env, PATH: previous ? `${binDir}:${previous}` : binDir };
}

function envRecord(env: Map<string, string> | Record<string, string>): Record<string, string> {
  if (env instanceof Map) return Object.fromEntries(env);
  return { ...env };
}

function stdinText(stdin: CommandCtx["stdin"]): string {
  if (!stdin) return "";
  if (typeof stdin === "string") return stdin;
  return new TextDecoder().decode(stdin);
}

async function readCached(deps: NodeDeps, integrity: string, file: string): Promise<string> {
  const bytes = await readPackageFile(deps.env.PACKAGES, integrity, file);
  if (!bytes) throw new Error(`cached package is missing ${file}`);
  return new TextDecoder().decode(bytes);
}

function ok(stdout: string): CommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(stderr: string): CommandResult {
  return { stdout: "", stderr, exitCode: 1 };
}

interface ParsedNpm {
  command?: string;
  script?: string;
  forward: string[];
  version: boolean;
  help: boolean;
  omitDev: boolean;
}

function parseNpm(args: string[]): ParsedNpm {
  const parsed: ParsedNpm = { forward: [], version: false, help: false, omitDev: false };
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      parsed.forward.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-v" || arg === "--version") parsed.version = true;
    else if (arg === "-h" || arg === "--help") parsed.help = true;
    else if (arg === "--ignore-scripts") continue;
    else if (arg === "--omit=dev" || arg === "--only=prod") parsed.omitDev = true;
    else if (arg === "--omit" && args[i + 1] === "dev") {
      parsed.omitDev = true;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unsupported flag ${arg}`);
    } else positionals.push(arg);
  }
  parsed.command = positionals[0];
  parsed.script = positionals[1];
  if (!parsed.forward.length && positionals.length > 2) parsed.forward = positionals.slice(2);
  return parsed;
}

interface ParsedNode {
  kind: "version" | "help" | "repl" | "eval" | "file" | "stdin" | "error";
  source?: string;
  file: string;
  filename: string;
  argv: string[];
  execArgv: string[];
  print: boolean;
  message?: string;
}

function parseNode(args: string[]): ParsedNode {
  const base: ParsedNode = { kind: "repl", file: "", filename: "", argv: [], execArgv: [], print: false };
  if (!args.length) return base;
  const execArgv: string[] = [];
  let index = 0;
  let print = false;
  let evalSource: string | undefined;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-v" || arg === "--version") return { ...base, kind: "version" };
    if (arg === "-h" || arg === "--help") return { ...base, kind: "help" };
    if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
      print = arg === "-p" || arg === "--print";
      evalSource = args[index + 1];
      if (evalSource === undefined) return { ...base, kind: "error", message: `${arg} requires an argument` };
      execArgv.push(arg);
      index += 2;
      const rest = args.slice(index);
      return {
        kind: "eval",
        source: evalSource,
        file: "",
        filename: "",
        argv: rest,
        execArgv,
        print,
      };
    }
    if (arg === "-") {
      return { ...base, kind: "stdin", argv: args.slice(index + 1), execArgv };
    }
    if (arg.startsWith("-")) return { ...base, kind: "error", message: `unsupported flag ${arg}` };
    return { ...base, kind: "file", file: arg, argv: args.slice(index), execArgv };
  }
  return { ...base, kind: "error", message: "missing script" };
}
