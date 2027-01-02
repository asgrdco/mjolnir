# @asgrd/mjolnir

A small wrapper around [`@cloudflare/computer`](https://github.com/cloudflare/computer) that gives an agent one workspace and one bash tool.

Commands just-bash can run stay on a [Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/) (`WorkerShellBackend`). Anything else runs on the container backend for the **same** workspace, so the files are shared. The worker shell comes with `git`, `curl`, `jq`, `python`, [`gh`](https://github.com/asgrdco/gh-cli), and worker-side `npm ci`, `npm run`, `npx`, and `node`.

`WorkerShellBackend` and `ContainerBackend` are experimental upstream. This package uses their public npm API and does not fork them.

## Install

```sh
npm install @asgrd/mjolnir @cloudflare/computer just-bash ai zod
```

`@cloudflare/computer`, `ai`, and `zod` are peer dependencies. `just-bash` is used to parse scripts when choosing a backend.

## Quick start

The durable object owns the workspace and the container. Construct mjolnir in a base class (so it exists before `withWorkspace` builds the workspace), and forward `alarm` plus the container's `/api` websocket.

```ts
import { DurableObject } from "cloudflare:workers";
import {
  getWorkspace,
  WorkspaceProxy,
  WorkspaceServiceProxy,
  withWorkspace,
  type WorkspaceOptions,
} from "@cloudflare/computer";
import { withWorkspaceContainer } from "@cloudflare/computer/backends/container";
import { createMjolnir, type Mjolnir } from "@asgrd/mjolnir";

export { WorkspaceProxy, WorkspaceServiceProxy };

class Base extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  readonly mjolnir: Mjolnir;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.mjolnir = createMjolnir({
      ctx,
      storage: ctx.storage,
      loader: env.LOADER,
      host: { binding: "MjolnirAgent", id: ctx.id.toString(), name: ctx.id.name },
      container: () => this,
      getWorkspace: () => getWorkspace(this),
      env: { GH_TOKEN: env.GH_TOKEN },
      gh: { wasmURL: env.GH_WASM_URL },
      packages: env.PACKAGES,
      containerOptions: { name: "app", instance: "standard-2" },
    });
  }
}

export class MjolnirAgent extends withWorkspace(
  Base,
  (self) => self.mjolnir.workspaceOptions as WorkspaceOptions,
) {
  async alarm() {
    await this.mjolnir.onContainerAlarm();
  }

  async fetch(request: Request) {
    if (new URL(request.url).pathname === "/api") return this.mjolnir.handleFetch(request);
    return new Response("ok");
  }
}
```

The worked example, including the `WorkspaceOptions` cast `withWorkspace` wants, is [`example/src/index.ts`](example/src/index.ts).

```ts
const result = await mjolnir.exec("jq . package.json");
// { stdout, stderr, exitCode, backend: "worker-shell", decision }

const built = await mjolnir.exec("npm test");
// backend: "worker-shell" — npm run stays on the worker and may still
// hand the script body to the container if the script needs it

const native = await mjolnir.exec("make test");
// backend: "container-shell", container: "start" | "reuse"
```

`exec` always passes `encoding: "utf8"`. For bytes, mounts, or another backend, use `mjolnir.workspaceOptions` with `withWorkspace` and call `workspace.runtime` yourself.

## Public API

| Export | Role |
| --- | --- |
| `createMjolnir(options)` | Builds the shell, the container backend, and the workspace options. |
| `mjolnir.exec(command, options?)` | Runs a script on the worker or the container. |
| `mjolnir.decide(command)` | The routing decision, without running anything. |
| `mjolnir.bashTool()` / `mjolnir.bashTools()` | Vercel AI SDK bash tool. |
| `mjolnir.handleFetch(request)` | Container dial-back (`/api` websocket). |
| `mjolnir.onContainerAlarm()` | Idle-timeout handler. Call it from `alarm()`. |
| `mjolnir.workerCommands` | The command names that stay on the worker. |
| `decideBackend(command, names)` | Same decision, given an explicit set. |
| `buildWorkerCommands(customisation?)` | The default set, plus your adds and removes. |
| `createBashTool(executor)` | The AI SDK tool, if you already have an `exec`. |
| `DEFAULT_CONTAINER_IDLE_TIMEOUT_MS` | Five minutes. |
| `GH_CLI_COMMIT`, `GH_WASM_EXEC_GO` | The vendored gh runtime and the Go it matches. |

`createMjolnir` options:

| Option | Default | |
| --- | --- | --- |
| `storage`, `ctx`, `loader`, `host`, `container`, `getWorkspace` | required | Host durable object, Worker Loader, container host. |
| `env` | `{}` | Passed to every exec. `gh` reads `GH_TOKEN`, `GITHUB_TOKEN`, or `GH_ENTERPRISE_TOKEN`. |
| `egress` | `{ mode: "direct" }` | Used for both backends unless `shell.egress` or `containerOptions.egress` is set. `gh` and `curl` need a path to the network. |
| `gh` | enabled | `{ wasmURL, wasmExecSource? }`, or `false`. |
| `packages` | required for node | R2 bucket for the shared npm cache. |
| `node` | enabled | `{ registry? }`, or `false` to leave `npm` / `npx` / `node` on the container. |
| `biome` | enabled with `node` | `{ globs?, changedOnly? }`, or `false` to leave `biome` on the container. |
| `gh.wasmExecSource` | Go 1.27.5 `wasm_exec.js` | Replace this when `gh.wasm` was built with a different Go. |
| `commands` | the defaults below | `remove`, `worker`, `add`, `override`. |
| `shell` | | `id`, `loaderId`, `compatibilityDate`, `compatibilityFlags`, `egress`. |
| `containerOptions` | | The rest of `ContainerBackend`'s options: `instance`, `name`, `ignore`, `containerEnv`, `launch`, timeouts, `egress`. |
| `workspace` | | The rest of `Workspace`'s options: `mounts`, `sessionId`, `artifacts`, and so on. `storage` and `backends` are fixed. |
| `containerIdleTimeoutMs` | `300_000` | Idle time after the last container command. |
| `containerActivity` | status, `setInactivityTimeout`, `ctx.container.destroy()` | Pass this when the container lives on another durable object. |
| `now` | `Date.now` | Clock for the idle deadline. |

There is no published default URL for `gh.wasm`. You build it and host it (next section).

## Customising commands

The worker shell always has just-bash's core commands (`cat`, `grep`, `sed`, `awk`, `ls`, …), the shell builtins just-bash implements (`cd`, `export`, `test`, …), and the host commands `git`, `assets`, and `artifacts`. On top of that, mjolnir loads the `curl`, `jq`, and `python` groups from `@cloudflare/computer/shell/*`, and registers `gh`, `npm`, `npx`, `node`, `tsc`, and `biome`.

```ts
createMjolnir({
  // ...
  commands: {
    // Drop a default. `python` and `python3` are one feature: removing
    // either drops both. `npm`, `npx`, `node`, `tsc`, and `biome` are one feature too.
    remove: ["python"],
    // Names implemented by `add`. These win over `remove`.
    worker: ["ffmpeg"],
    // `npm`, `npx`, `node`, `tsc`, and `biome` drop together when any one of them is removed.
    add: [
      {
        // Replaces the empty hook the shell calls after `gh`.
        "mjolnir-user-commands.js": {
          js: `
            export function extraCommands() {
              return [{
                name: "ffmpeg",
                async execute() {
                  return { stdout: "", stderr: "ffmpeg is not in this isolate\\n", exitCode: 127 };
                },
              }];
            }
          `,
        },
      },
    ],
    // Replace a default group, or pass false to remove it.
    override: {
      jq: false,
    },
  },
});
```

`add` groups are merged last, so a repeated module name replaces ours. Replacing `shell.js` replaces the subclass that registers `gh`. The original class is still available as `shell-base.js`, and `gh-bootstrap.js` exports `ghCommand(env)`, so a replacement can extend `BaseShellWorker` and call both.

Modules in the loader table are source strings. They cannot import npm packages unless you also put that source in the group.

`shell` and `containerOptions` forward the other backend fields (`loaderId`, `ignore`, `launch`, `instance`, …). `workspace` forwards the other workspace fields (`mounts`, and so on).

## `npm`, `npx`, `node`, `tsc`, and `biome`

These run in the worker shell. `node: false`, or `commands.remove` of any one of `npm`, `npx`, or `node`, drops `npm`, `npx`, `node`, `tsc`, and `biome` and the router sends them to the container. `biome: false` drops only `biome`. `exec(command, { backend: "container" })` forces one script onto the container without changing the default.

`npm ci` is the only install command. `npm install` is not implemented; use the container for that. `npm ci` reads `package-lock.json` (lockfileVersion 2 or 3), fetches any tarball the lockfile names that is not already in the R2 cache, checks the lockfile integrity against the gzipped tarball, and stores the extracted package. It does not copy package bytes into the workspace, and it does not run lifecycle scripts (`preinstall`, `install`, `postinstall`). Those scripts often need a compiler; run `npm ci` on the container when you need them.

### R2 layout

One bucket, shared by every workspace. Keys are content-addressed by the integrity digest, so two projects that pin the same package share one copy.

```
pkg/v1/<algorithm>/<hex>/meta.json
pkg/v1/<algorithm>/<hex>/files/<path-inside-package>
pkg/v1/bins/<url-encoded-bin-name>.json
```

`<algorithm>` is `sha512` (also `sha384`, `sha256`, or `sha1` when the lockfile says so). `<hex>` is that digest. `meta.json` is written last; its presence means the package is complete. It lists every file, directory, and symlink, plus the `bin` map. The bin index lets `npx` run a cached package that is not in the current lockfile. A second `npm ci` or `npx` of a package already stored does not download the tarball again.

The install manifest (which `node_modules` path points at which integrity) is stored on the durable object under `mjolnir:node-mount` and written to `/workspace/.mjolnir/node-mount.json` so you can see it. That file is a map, not the packages.

Pass the bucket to `createMjolnir`:

```ts
createMjolnir({
  // ...
  packages: env.PACKAGES,
  node: { registry: "https://registry.npmjs.org" }, // optional; this is the default
});
```

Wrangler:

```jsonc
"r2_buckets": [{ "binding": "PACKAGES", "bucket_name": "mjolnir-packages" }]
```

### Read-only mount

`createMjolnir` registers a passthrough mount at `/workspace/node_modules` with `mode: "read-only"`. `@cloudflare/computer` rejects writes there with `EROFS` (`read-only mount at /workspace/node_modules: cannot modify`). `ls` and `cat` in the shell read the cache through that mount. Package bytes are not in the workspace SQLite, and the container sync skips the read-only mount, so a command that falls through to the container does not see `node_modules`.

`npm ci` in a directory other than `/workspace` is recorded in the manifest and is visible to `node`, but the workspace mount itself is `/workspace/node_modules`. Run `npm ci` with the project at `/workspace`.

### `npm run` and `npx`

`npm run` (and `npm test` / `npm start`) reads `package.json`, sets the usual environment (`npm_lifecycle_event`, `npm_lifecycle_script`, `npm_package_name`, `npm_package_version`, `npm_package_json`, `npm_config_user_agent`, `npm_execpath`, `npm_node_execpath`, `INIT_CWD`), and puts `node_modules/.bin` on `PATH`. The script body goes back through the router. A bin such as `eslint` or `left-pad` is rewritten to `node <script>` before that, because just-bash runs registered commands rather than files on `PATH`. If the script still contains a command outside the worker set (`make`, `cargo`, …), the original script is executed on the container. A script that mixes a worker bin with a container command therefore runs entirely on the container, which does not have the mount.

`npx <bin>` runs a bin from the local manifest, or from the R2 cache. If the package is not cached it is fetched from the registry into the cache (not into the workspace) and the bin is run with `node`.

### `node`

`node -e`, `node -p`, `node script.js`, and `node -` compile the script as its own Dynamic Worker module. Literal `require` / `import` edges are wrapped the same way, because Dynamic Workers reject `eval` and `new Function`. A graph past 60 MiB is refused before load: workerd's module limit is 64 MiB.

Before the worker starts, the graph walk looks at the entry script and every local and `node_modules` file it reaches. If any of those files imports `fs` or `node:fs`, or uses a `require()` / `import()` whose argument is not a string literal, the command runs on the container instead. The worker is not started, so that fallback has no partial writes. `npm run` and `npx` reach the same check when they launch `node`.

`fs/promises` and `node:fs/promises` stay on the worker. Each call goes back to the durable object's workspace. A read sees a write made by anything else while the script is running. There is no snapshot and no write journal. A file larger than 1 MiB is read in ranges through `open` and `FileHandle.read`, so one call does not have to carry the whole file. Writes under `/workspace/node_modules` throw `EROFS`.

The worker's outbound is the worker's default `fetch`. This workerd cannot use a durable-object stub as `globalOutbound`. The worker entry forwards `https://mjolnir-node-fs/fs?id=<durable object id>` to that object, and the object calls `mjolnir.handleFetch`. Both hops are in the example.

| Surface | Behaviour |
| --- | --- |
| `fs/promises` | `readFile`, `writeFile`, `appendFile`, `mkdir`, `rm`, `rmdir`, `unlink`, `rename`, `copyFile`, `readdir`, `stat`, `lstat`, `access`, `readlink`, `symlink`, `chmod`, `realpath`, and `open` with ranged `read`. |
| Package paths | Read-only. Mutations throw `EROFS`. |
| `process` | `argv`, `execArgv`, `env`, `cwd` / `chdir`, `exit` / `exitCode`, `stdout` / `stderr` / `stdin`, `platform` `linux`, `arch` `x64`. |
| `child_process` | `exec` goes back through the shell router. `execSync` and `spawnSync` throw `ENOSYS`. |
| `path`, `os`, `buffer`, `events`, `stream`, `util`, `url`, `assert`, `zlib`, `crypto`, `tls`, `http`, `https` | The Workers `nodejs_compat` implementations, with the same `tls.rootCertificates` and `X509Certificate` fallbacks as before. |

`registerWorkerCli` is the hook for a worker-side handler for a specific bin. `tsc` and `biome` register themselves. A handler that returns a result finishes the invocation. Returning `null` continues with the graph walk. `vitest` is not registered yet.

### `tsc`

Bare `tsc`, `npx tsc`, `npx tsc6`, and `npm run` scripts whose first word is `tsc` stay on the worker when the workspace has a JavaScript compiler at `node_modules/typescript/lib/_tsc.js` (TypeScript 5.7 through 6.x, including 6.0.3). TypeScript 7 ships a native binary and has no `_tsc.js`, so that install falls back to the container.

The generic `node` path cannot run `tsc`: the compiler uses synchronous `fs`, and Dynamic Workers reject `eval` and `new Function`. The worker loads `_tsc.js` as its own module (about 6.2 MiB) with an in-memory `fs`. The host preloads workspace files, TypeScript `lib.*.d.ts`, and `node_modules` listings plus `package.json` / `.d.ts` files. Those listings come from the R2 package `meta.json`, so `typescript/lib`, `@types/*`, and dependency files are visible even though `npm ci` never copies package bytes into the workspace. If the compiler stats or reads a path that was not loaded, the host fetches it when it exists and re-runs, up to three rounds. Outputs (`.js`, `.d.ts`, `.map`, `.tsbuildinfo`, `tsconfig.json` from `--init`) are written back afterwards. `/workspace/node_modules` stays read-only; a write there fails with `EROFS`.

These modes fall back to the container instead of failing:

- `--watch` / `-w`, `--watchFile`, `--watchDirectory`
- `--generateTrace`, `--generateCpuProfile`
- `tsconfig` `watchOptions` or `compilerOptions.plugins`
- no JavaScript `_tsc.js` (compiler missing, or TypeScript 7+)

`--version`, `--noEmit`, `-p`, emit, `incremental`, `extends`, NodeNext resolution, `-b`, `--showConfig`, `--listFilesOnly`, `--init`, and non-zero exit codes on type errors stay on the worker.

### `biome`

Bare `biome`, `npx biome`, `npx @biomejs/biome`, and `npm run` scripts whose first word is `biome` stay on the worker when the workspace has `@biomejs/wasm-bundler` (verified on 2.6.12). The generic `node` path cannot run the Biome CLI: it launches a native binary.

`WebAssembly.compile` and `new WebAssembly.Module` are disallowed in this workerd. The host reads `biome_wasm_bg.wasm` from `node_modules` (including the R2 mount) in 1 MiB ranges and passes those bytes to a Dynamic Worker as `{ wasm: ArrayBuffer }`. The loader delivers a precompiled `WebAssembly.Module`, and the worker instantiates it. The wasm is not bundled into the host Worker. On startup the module allocates about 75 MiB of the isolate's 128 MiB, so the snapshot is kept small.

```ts
createMjolnir({
  // ...
  biome: {
    globs: ["**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,json,jsonc,css,html}"],
    changedOnly: true,
  },
});
```

`globs` defaults to the list above. `changedOnly` defaults to `true`: `format`, `lint`, and `check` with no paths run only on matching files whose Durable Object `vfs_nodes.rev` is newer than the stored Biome cursor. The first `exec` records that cursor when the workspace has no files yet, so a later clone or write is visible as a higher `rev` and the first path-less check does not walk the tree. A workspace that already has files and no cursor (created before this change) still treats every matching file as changed. After a path-less run that exits 0 the cursor for that cwd and glob set is set to the workspace `rev` captured at scan time. A failed run leaves the cursor in place so the next run still sees those files. Deletes are dropped only when the path has no live file. `biome ci` with no paths still scans every matching file. Explicit file paths load only those files. A missing explicit path exits non-zero. A directory argument loads matching files under that directory. `.` is a directory argument. Only the targeted files plus `biome.json` / `biome.jsonc` (and relative `extends`) are loaded into the snapshot. Extended configs are merged before Biome runs. `files.includes`, protected files, and `.gitignore` when `vcs.useIgnoreFile` is set are applied through Biome. A snapshot over 8 MiB falls back to the container. `node_modules` is not walked.

Each container fallback writes `mjolnir: biome falling back to the container:` and the reason to the worker log. These modes fall back to the container instead of failing:

- `--watch`, `--staged`, `--changed`, `--since`
- daemon commands `start`, `stop`, `lsp-proxy`
- `migrate` and other unsupported subcommands or flags
- `@biomejs/wasm-bundler` is not installed
- the host cannot read the wasm or glue
- the snapshot is over 8 MiB
- `biome` is disabled, or the worker Biome runner is unavailable

`format`, `lint`, `check`, and `ci` stay on the worker, including `--write` / `--unsafe` where Biome supports them, explicit file or directory targets, diagnostics, and non-zero exit codes. `--write` writes modified files back asynchronously. `/workspace/node_modules` stays read-only. `init` and `--version` stay on the worker.

Not supported on the worker, and documented so a script can fail loudly instead of half-working:

- `fs` and `node:fs`. Those commands run on the container.
- Native addons, `vm`, `worker_threads`, `cluster`, `dgram`, `inspector`, and `net` sockets.
- `http.Server` / `https.Server`, agents, and raw sockets. `http.get` is fetch-shaped.
- Interactive REPL, TTY, and readline.
- Top-level await in a required file. The entry script may be async.
- ESM that is not a straight rewrite of `import` / `export` into CommonJS.
- A single package extract is capped at 64 MiB.

The container does not see `/workspace/node_modules`. `@cloudflare/computer`'s public `ContainerBackend` options are the container host, workspace ref, egress, and `ignore`. Sync pushes `vfs_nodes` and `vfs_changes`. A passthrough mount is not in that log, and there is no public option that mounts the R2 cache inside `computerd`. A fallback that needs those packages needs that API first.

`node -v` reports `v26.15.1`, matching the Node 26 line on the container image. `npm -v` reports `12.2.3`. Node 26 ships npm 11, so the image installs that npm 12 release on top of it. `process.platform` / `process.arch` are `linux` / `x64`.

## `gh`

`gh` is the [WebAssembly port](https://github.com/asgrdco/gh-cli/blob/trunk/wasm/README.md) of the GitHub CLI, registered through that repo's `@cloudflare/computer` integration (`ghShellModuleGroup`). The integration is vendored from commit `GH_CLI_COMMIT` (see `vendor/NOTICE.md`). The wasm binary is about 37 MB (about 8 MB gzip), which is too large to put in a Worker script, so the host **fetches it** on the first `gh` call and the Worker Loader compiles `{ wasm: ArrayBuffer }`. Isolates cannot call `WebAssembly.compile(bytes)` (`CompileError: Wasm code generation disallowed by embedder`); `import ghWasm from "./gh.wasm"` yields a compiled `WebAssembly.Module` that `WebAssembly.instantiate` can run. The binary is not bundled in the host Worker and is not loaded into the shell isolate. Biome uses the same Worker Loader wasm path.

Build it from a checkout of [asgrdco/gh-cli](https://github.com/asgrdco/gh-cli), with the Go toolchain in that repo's `go.mod` (`toolchain go1.27.5`):

```sh
./wasm/build.sh
```

That writes `bin/gh.wasm` and a matching `wasm/computer/vendor/wasm_exec.js`. Host `bin/gh.wasm` somewhere this worker can `fetch` (R2 behind a public URL, a release asset, …). There is no default URL.

```ts
gh: {
  wasmURL: "https://cdn.example.com/gh.wasm",
  // Only when the binary was not built with Go 1.27.5:
  wasmExecSource: wasmExecJs,
}
```

The shipped `wasm_exec.js` is Go 1.27.5. It has to match the compiler that produced the wasm. Pass `gh.wasmExecSource` with the `wasm_exec.js` from that `GOROOT` (`lib/wasm/wasm_exec.js`, or `misc/wasm/wasm_exec.js` on older trees).

The host must be able to fetch that URL. `gh` itself runs in an on-demand Dynamic Worker whose outbound is the host worker, so the worker's default `fetch` has to forward `mjolnir-node-fs` to the durable object (same hop as `node`) and send other outbound requests, including `api.github.com`, on to the network. The default `{ mode: "direct" }` shell egress still matters for `curl`. Set `GH_TOKEN`, `GITHUB_TOKEN`, or `GH_ENTERPRISE_TOKEN` on `env`. There is no browser login and no keyring. `gh` does not shell out to `git`; clone and checkout stay on the workspace `git` command. Pipes to the shell `jq` replace `gh --jq`.

`gh: false` leaves `gh` off the worker. The router then sends `gh` to the container, which does not include this wasm build unless you add it to the image.

## AI SDK

The tool matches the [`bash-tool`](https://github.com/vercel-labs/bash-tool) result shape: `{ stdout, stderr, exitCode }` and an input of `{ command }`. It hides the worker/container choice.

```ts
import { generateText, streamText } from "ai";

const { text } = await generateText({
  model,
  prompt: "Summarise the repo",
  tools: mjolnir.bashTools(),
});

// Or one tool: tools: { bash: mjolnir.bashTool({ description }) }
await streamText({ model, prompt, tools: { bash: mjolnir.bashTool() } });
```

`createBashTool({ exec })` is the same tool when the executor is not a mjolnir instance. `bashTool()` only runs `exec`; it does not add `readFile` / `writeFile`. Those are separate `@cloudflare/computer` tools (`createAITools`) if you want them beside `bash`.

## Container fallback

### Which backend

The script is not split. One `exec` is one backend, so pipes, `&&` / `||`, and redirections keep a single shell.

A script stays on the worker when every command word is a static literal in `workerCommands`. It goes to the container when:

| Situation | Example | Reason |
| --- | --- | --- |
| Any command is outside the set, including inside `$()`, process substitution, `if`, or `{ }` | `cat notes.md \| make test` | `unsupported-command` |
| The command word is not a literal | `$cmd install` | `dynamic-command` |
| `bash` / `sh` runs a file, or `source` / `.` reads one | `bash script.sh` | `dynamic-command` |
| `bash -c`, `sh -c`, or `eval` hides a script that itself needs the container | `bash -lc 'make test'` | `unsupported-command` |
| just-bash cannot parse it | an unmatched quote | `parse-error` |

`env`, `timeout`, `xargs`, `exec`, `command`, and `builtin` are unwrapped far enough to see the command they run. `command -v make` counts as `make`, because the worker would otherwise report it missing. `time make test` is just `make` (the parser drops `time`). `npm`, `npx`, `node`, `tsc`, and `biome` are in the worker set unless you opt out, so `npm test` stays on the worker; the script body is routed again from inside `npm run`.

`commands.worker` and `exec(command, { backend: "worker" \| "container" })` are the escape hatches. Forcing `"worker"` does not make just-bash grow a new binary; it only skips the router.

### Files

Both backends are registered on one `Workspace`. The worker shell writes the host SQLite directly. A container exec pushes that store into the container before the command and pulls it back after (`sync` defaults to waiting, not `"defer"`). A file written by `echo hi > /workspace/hello.txt` on the worker is visible to a later `npm test` on the container, and a file the container writes under the mount is visible to the next worker command.

The mount point is `/workspace`. Paths outside it (the container's `/tmp`, packages in `ignore` globs) stay on that side. Put shared work under `/workspace`.

### Idle timeout

The container is not started for worker commands.

1. The first container command launches one (`container: "start"`). `ContainerBackend.start` is idempotent: a container that is already running with the same launch spec is adopted.
2. After the command settles (success or failure), the deadline becomes now + `containerIdleTimeoutMs` (default **5 minutes**). The durable object alarm is set to that time, and `setInactivityTimeout` is set to the same duration so a sleeping object does not keep the container up longer than mjolnir would.
3. Another container command before the deadline reuses it (`container: "reuse"`) and **resets** the deadline.
4. The alarm is taken down while a container command is in flight, so a slow command is not destroyed by the previous deadline. If an alarm was already queued, `onContainerAlarm` sees the command in flight and leaves the container up; the `after` step writes a new deadline.
5. When the alarm fires and the deadline has passed, the container is **destroyed** (`ctx.container.destroy`). The next container command starts a fresh one.
6. If the window elapsed but the alarm has not run yet, the next container command destroys the stale container itself and then starts one.

`containerIdleTimeoutMs: 0` means every container command starts a fresh container.

This only works if the durable object implements `alarm()` and calls `mjolnir.onContainerAlarm()`. The idle record lives in DO storage under `mjolnir:container-idle`.

## Run the example

```sh
npm install
npm run build
cd example
npx wrangler secret put GH_TOKEN
npx wrangler secret put GH_WASM_URL
npm run dev
```

Build first: the example resolves `@asgrd/mjolnir` from `dist/`. `npm run dev` runs `wrangler dev` in `example/`.

## Wrangler

[`example/wrangler.jsonc`](example/wrangler.jsonc) is a working skeleton. You need all of the following.

**Compatibility.** `nodejs_compat` and `experimental` (the Worker Loader is experimental).

**Worker Loader.** The shell is minted through this binding, `node` compiles each script through the same binding, and `gh` loads `{ wasm: ArrayBuffer }` through it on demand.

```jsonc
"worker_loaders": [{ "binding": "LOADER" }]
```

**Package cache.** An R2 bucket, bound as `PACKAGES` and passed to `createMjolnir({ packages })`.

```jsonc
"r2_buckets": [{ "binding": "PACKAGES", "bucket_name": "mjolnir-packages" }]
```

**Container and durable object.** The same class owns the SQLite workspace and the container. `scheduling_policy: "durable_object"` is what `ContainerBackend` drives. `instance_type` on the containers block is rejected under that policy; set `containerOptions.instance` instead (`"standard-2"` in the example). The image key (`"app"`) is `containerOptions.name`.

```jsonc
"containers": [{
  "class_name": "MjolnirAgent",
  "scheduling_policy": "durable_object",
  "images": { "app": { "dockerfile": "./Dockerfile" } }
}],
"durable_objects": {
  "bindings": [{ "name": "MjolnirAgent", "class_name": "MjolnirAgent" }]
},
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["MjolnirAgent"] }]
```

The image has to run `computerd`. [`example/Dockerfile`](example/Dockerfile) copies it from `ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.5` (the same version as the `@cloudflare/computer` peer) onto Debian with `git`, `curl`, `jq`, `python3`, Node 26, and npm 12. Node on the image is the fallback for a script `npm run` sends back, and for `node: false`. Add anything else your agents run on the container there.

**Re-exports.** The worker entry must re-export `WorkspaceServiceProxy` and `WorkspaceProxy` from `@cloudflare/computer` so `ctx.exports` can build the shell and container loopbacks.

**Egress.** Default is `{ mode: "direct" }` on both backends, so `curl` can leave the isolate. The host fetches `gh.wasm`; `gh` API calls leave the on-demand Dynamic Worker through the host worker's default `fetch`. Lock shell or container egress down with `shell.egress` / `containerOptions.egress` (`"none"` or `"http-gateway"`) when you do not want that. A gateway has to allow GitHub if container commands use `gh`.

**Secrets.**

```sh
wrangler secret put GH_TOKEN
wrangler secret put GH_WASM_URL
```

`GH_TOKEN` is the exec environment (also accepted: `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`). `GH_WASM_URL` is configuration for `gh.wasmURL`, not an exec variable; the example reads it from the environment and passes it into `createMjolnir`. Do not put the token in the command string. The AI SDK tool description says the same thing.

**Fetch and alarm.** Forward `POST` upgrades on `/api` to `mjolnir.handleFetch`. The worker's default `fetch` must also forward `https://mjolnir-node-fs/` to the durable object, and must `fetch(request)` for outbound calls that the `gh` Dynamic Worker sends through that same export (`api.github.com` and the rest of the GitHub API). The example treats a missing `request.cf` as that outbound hop. Implement `alarm()` and call `mjolnir.onContainerAlarm()`, or the container will not be destroyed on the idle timer (the platform inactivity timeout is only a backstop).

## What the tests cover

Routing (including mixed pipelines, wrappers, `bash -c`, dynamic words, parse errors, and `npm` / `npx` / `node` staying on the worker), the default command set and customisation, the `gh` module group, host-side `gh.wasm` fetch caching, AI SDK tool wiring, and the container idle lifecycle (start, reuse, reset, destroy, in-flight alarm) with fakes. Constructing `WorkerShellBackend` and `ContainerBackend` is checked against the installed package.

`npm ci` is tested with a fake registry and an in-memory R2: a missing tarball is fetched, its integrity is checked, a second run does not fetch it again, a mismatch stores nothing, and the read-only mount serves the file without copying it into the workspace. An emulated `node` runs an `fs/promises` script (`writeFile`, `readFile`, `appendFile`, `mkdir`, `readdir`, `rename`, `symlink`, `readlink`, `lstat`, `realpath`, `access`, `open` / `read`, `chmod`, `copyFile`, `rm`, and `EROFS` on the mount) against that workspace. A second read sees a write made from outside the process, and a file larger than 1 MiB is read in ranges. The preflight sends `require("fs")`, `import "node:fs"`, a local dependency, a `node_modules` dependency, and a dynamic `require` or `import` to the container, and `node` does that before the worker starts. A Miniflare Worker Loader runs the same runtime: the write is visible immediately, the mount write is `EROFS`, and the second read sees the parent's update. `process.exit` codes, `child_process.exec` routed through the shell, `spawnSync` returning `ENOSYS`, `npm run` bin rewriting, container fallback, and `npx` from the cache are covered the same way.

TypeScript 6.0.3 is compiled in-process against the in-memory `fs` (`--version`, `--noEmit`, emit, incremental, `extends`, NodeNext, `@types`, untyped packages, `-b`, `--showConfig`, `--listFilesOnly`, `--init`, type errors) and again inside Miniflare's Worker Loader. Watch, missing `_tsc.js`, `npx tsc`, `npm run`, bare `tsc`, and `tsc` against an R2-mounted `node_modules` that is not materialized in the workspace are covered as well.

Biome 2.6.12 is run in-process against `@biomejs/wasm-bundler` (`format --write`, lint diagnostics, `biome.json`, `init`, `--version`, changed-file glob detection) and again inside Miniflare's Worker Loader with the wasm passed as a precompiled module. R2-mounted `wasm-bundler` bytes, container fallback for `--watch` and a missing wasm package, `npx biome`, and `npm run` are covered as well.

A Miniflare Worker Loader also compiles a `{ wasm: ArrayBuffer }` module, instantiates it, and runs the `gh` worker entry with that compiled module. Runtime `WebAssembly.compile(bytes)` is rejected with `Wasm code generation disallowed by embedder`, so the test fails if `gh` falls back to compiling bytes. The same isolate reads and writes a workspace file through the `gh` filesystem bridge.

The workerd binary shipped with the installed Miniflare accepts compatibility dates through `2025-12-10`, so that test pins the date there. `createMjolnir`'s `runNode`, `runBiome`, and `runGh` use `2026-06-17`, matching the example worker. A real container and a running `computerd` are not part of the test run.

## Limitations

- The router sees static command words. `` $cmd ``, `source`, and `bash script.sh` go to the container even when the hidden script would have been fine on the worker.
- `python` on the worker is `@cloudflare/computer`'s just-bash python, not the image's CPython. Remove `python` when a script needs the system interpreter or native modules; it then runs in the container.
- Worker `npm ci` does not run install scripts and does not copy `node_modules` into the workspace. The container does not see the read-only mount. Remove `npm` (or pass `node: false`) when a script needs the image's npm.
- `node` on the worker is the Dynamic Worker runtime described above, not the image's Node binary. The module graph stops at 60 MiB. Sync `child_process` is `ENOSYS`.
- Worker `tsc` runs the JavaScript compiler only. Watch mode, tracing, CPU profiles, tsconfig plugins, and TypeScript 7's native binary go to the container. The container still cannot see the read-only `node_modules` mount.
- Worker `biome` runs `@biomejs/wasm-bundler`. Watch, VCS modes, the daemon, `migrate`, and a missing wasm package go to the container. Path-less `check` / `lint` / `format` default to changed matching files; pass `.` or set `biome.changedOnly: false` for a full scan.
- `git` on the worker is the workspace git client (clone, status, diff, log, and the rest of that CLI), not a git binary. Removing `git` sends it to the container's git.
- `gh` on the worker cannot spawn git, log in through a browser, or run extensions. See the [wasm README](https://github.com/asgrdco/gh-cli/blob/trunk/wasm/README.md).
- Files outside `/workspace`, and paths matched by `containerOptions.ignore`, are not shared.
- The host bundle includes the `curl`, `jq`, and `python` module groups, plus the `npm` / `node` command module, because the choice to load them is made at runtime. The Dynamic Worker only receives the groups that are actually enabled.
