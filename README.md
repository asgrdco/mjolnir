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
| `node` | enabled | `{ registry?, backend? }`. `backend` is `"snapshot"` (default) or `"quickjs"`. `false` leaves `npm` / `npx` / `node` on the container. |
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

The worker shell always has just-bash's core commands (`cat`, `grep`, `sed`, `awk`, `ls`, …), the shell builtins just-bash implements (`cd`, `export`, `test`, …), and the host commands `git`, `assets`, and `artifacts`. On top of that, mjolnir loads the `curl`, `jq`, and `python` groups from `@cloudflare/computer/shell/*`, and registers `gh`, `npm`, `npx`, and `node`.

```ts
createMjolnir({
  // ...
  commands: {
    // Drop a default. `python` and `python3` are one feature: removing
    // either drops both. `npm`, `npx`, and `node` are one feature too.
    remove: ["python"],
    // Names implemented by `add`. These win over `remove`.
    worker: ["ffmpeg"],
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

`add` groups are merged last, so a repeated module name replaces ours. Replacing `shell.js` replaces the subclass that registers `gh`. The original class is still available as `shell-base.js`, and `gh-bootstrap.js` exports `ghCommand()`, so a replacement can extend `BaseShellWorker` and call both.

Modules in the loader table are source strings. They cannot import npm packages unless you also put that source in the group.

`shell` and `containerOptions` forward the other backend fields (`loaderId`, `ignore`, `launch`, `instance`, …). `workspace` forwards the other workspace fields (`mounts`, and so on).

## `npm`, `npx`, and `node`

These run in the worker shell. `node: false`, or `commands.remove` of any one of `npm`, `npx`, or `node`, drops all three and the router sends them to the container. `exec(command, { backend: "container" })` forces one script onto the container without changing the default.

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

`node -e`, `node -p`, `node script.js`, and `node -` run the script on a Dynamic Worker. `node.backend` chooses how.

`snapshot` (the default) compiles the script for V8. Literal `require` / `import` edges are wrapped as modules, because that worker rejects `eval` and `new Function`. The filesystem is a snapshot of up to 32 MiB. Sync reads see that snapshot. Writes are journaled and applied to the workspace when the process exits, so the next shell command and the next container sync see them. A graph past 60 MiB is refused before load: workerd's module limit is 64 MiB.

`quickjs` runs the same script in QuickJS (Asyncify wasm) inside one warm isolate, `loader.get("mjolnir-quickjs-node")`. Each sync `fs` call suspends the wasm stack, the host reads or writes the workspace, and the interpreter resumes. A sync read sees a write made by anything else while the process is running. Nothing is journaled. The package mount is still read-only (`EROFS`).

```ts
createMjolnir({
  // ...
  node: { backend: "quickjs" },
});
```

On a warm in-process run, snapshot is the faster of the two: about 1.1 ms vs 4.7 ms for a one-file read, 2.1 ms vs 13 ms for 40 writes and reads, and 2.1 ms vs 15 ms for a chain of 40 `require`s. The first QuickJS command on a fresh isolate also pays to compile the 1 MiB wasm module. Use `quickjs` when a running script must observe the workspace changing under it. Use `snapshot` otherwise.

QuickJS cannot pause a native call on its own. `JS_CallInternal` keeps the frame on the C stack and calls the host function as an ordinary C call, so the host has to return a value before the interpreter continues. Asyncify unwinds that whole wasm stack. JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`) works in this workerd with compatibility date `2025-12-10` and `nodejs_compat`, and it does not need another compatibility flag, but the published QuickJS build is the Asyncify one. Wrapping that binary with JSPI is not possible; it would have to be recompiled. The Asyncify module is 1,027,523 bytes, about twice the 503,134-byte sync build.

The warm isolate keeps the compiled wasm module and a counter of `run` calls. It does not keep the guest, the script, or the filesystem. Each command gets a new QuickJS context. Eviction drops the module; the next command compiles it again. Writes have already reached the workspace.

The isolate's outbound is the worker's default `fetch`, not the durable object. This workerd segfaults if a dynamic worker's entrypoint is a class, and a durable-object stub cannot be used as `globalOutbound` (`getSubrequestChannel` is unimplemented). The worker entry forwards `https://mjolnir-quickjs-host/fs?id=<durable object id>` to that object, and the object calls `mjolnir.handleFetch`. Both hops are in the example.

Inside either backend:

| Surface | Behaviour |
| --- | --- |
| `fs`, `fs/promises` | Sync, callback, and promise forms, plus streams. `stat`, `lstat`, `readdir`, `mkdir`, `rm`, `rename`, `symlink`, `readlink`, `realpath`, `access`, `open` / `read` / `close`, `watch`. |
| Package paths | Read-only. Mutations throw `EROFS`. |
| `process` | `argv`, `execArgv`, `env`, `cwd` / `chdir`, `exit` / `exitCode`, `stdout` / `stderr` / `stdin`, `platform` `linux`, `arch` `x64`. |
| `child_process` | `exec` goes back through the shell router. `execSync` and `spawnSync` throw `ENOSYS`. |
| `quickjs` `require` | Builtins `fs`, `fs/promises`, and `child_process`, plus a relative or absolute CommonJS file read from the live workspace. |

`snapshot` also has the Workers `nodejs_compat` implementations of `path`, `os`, `buffer`, `events`, `stream`, `util`, `url`, `assert`, `zlib`, `crypto`, `tls.rootCertificates`, and `http` / `https` `get` / `request` over `fetch`. `quickjs` does not. A script that needs those stays on `snapshot`.

Not supported, and documented so a script can fail loudly instead of half-working:

- Native addons, `vm`, `worker_threads`, `cluster`, `dgram`, `inspector`, and `net` sockets.
- `http.Server` / `https.Server`, agents, and raw sockets. `http.get` is fetch-shaped on `snapshot`.
- Interactive REPL, TTY, and readline.
- `fs.watch` observes writes made through this process's `fs` only. It does not see the shell or the container during the run, except that a later sync read on `quickjs` sees the bytes.
- On `snapshot`, sync `fs` only sees the preloaded snapshot. Async `fs` reads can still fetch a file the snapshot left out.
- On `snapshot`, dynamic `require(variable)` and top-level await in a required file. The entry script may be async.
- ESM that is not a straight rewrite of `import` / `export` into CommonJS (`snapshot`). `quickjs` evaluates CommonJS with `eval`.
- `chown` is visible to `stat` inside a `snapshot` process and is not stored on the workspace. Hard links flush as separate copies.
- A single package extract is capped at 64 MiB.
- QuickJS can suspend one host call at a time per wasm module. A nested `node` gets a second module.

`node -v` reports `v22.21.1`, matching the Node 22 line on the container image. `process.platform` / `process.arch` are `linux` / `x64`.

## `gh`

`gh` is the [WebAssembly port](https://github.com/asgrdco/gh-cli/blob/trunk/wasm/README.md) of the GitHub CLI, registered through that repo's `@cloudflare/computer` integration (`ghShellModuleGroup`). The integration is vendored from commit `GH_CLI_COMMIT` (see `vendor/NOTICE.md`). The wasm binary is about 37 MB (about 8 MB gzip), which is too large to put in a Worker script, so the shell **fetches it**.

Build it from a checkout of [asgrdco/gh-cli](https://github.com/asgrdco/gh-cli), with the Go toolchain in that repo's `go.mod` (`toolchain go1.27.5`):

```sh
./wasm/build.sh
```

That writes `bin/gh.wasm` and a matching `wasm/computer/vendor/wasm_exec.js`. Host `bin/gh.wasm` somewhere the Dynamic Worker can `fetch` (R2 behind a public URL, a release asset, …). There is no default URL.

```ts
gh: {
  wasmURL: "https://cdn.example.com/gh.wasm",
  // Only when the binary was not built with Go 1.27.5:
  wasmExecSource: wasmExecJs,
}
```

The shipped `wasm_exec.js` is Go 1.27.5. It has to match the compiler that produced the wasm. Pass `gh.wasmExecSource` with the `wasm_exec.js` from that `GOROOT` (`lib/wasm/wasm_exec.js`, or `misc/wasm/wasm_exec.js` on older trees).

Egress for the shell must allow that URL and `api.github.com`. The default `{ mode: "direct" }` does. Set `GH_TOKEN`, `GITHUB_TOKEN`, or `GH_ENTERPRISE_TOKEN` on `env`. There is no browser login and no keyring. `gh` does not shell out to `git`; clone and checkout stay on the workspace `git` command. Pipes to the shell `jq` replace `gh --jq`.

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

`env`, `timeout`, `xargs`, `exec`, `command`, and `builtin` are unwrapped far enough to see the command they run. `command -v make` counts as `make`, because the worker would otherwise report it missing. `time make test` is just `make` (the parser drops `time`). `npm`, `npx`, and `node` are in the worker set unless you opt out, so `npm test` stays on the worker; the script body is routed again from inside `npm run`.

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

**Worker Loader.** The shell is minted through this binding, and `node` compiles each script through the same binding.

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

The image has to run `computerd`. [`example/Dockerfile`](example/Dockerfile) copies it from `ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.5` (the same version as the `@cloudflare/computer` peer) onto Debian with `git`, `curl`, `jq`, `python3`, and Node. Node on the image is the fallback for a script `npm run` sends back, and for `node: false`. Add anything else your agents run on the container there.

**Re-exports.** The worker entry must re-export `WorkspaceServiceProxy` and `WorkspaceProxy` from `@cloudflare/computer` so `ctx.exports` can build the shell and container loopbacks.

**Egress.** Default is `{ mode: "direct" }` on both backends, so the shell can fetch `gh.wasm` and call `api.github.com`, and `curl` can leave the isolate. Lock it down with `shell.egress` / `containerOptions.egress` (`"none"` or `"http-gateway"`) when you do not want that. A gateway has to allow the wasm host as well as GitHub.

**Secrets.**

```sh
wrangler secret put GH_TOKEN
wrangler secret put GH_WASM_URL
```

`GH_TOKEN` is the exec environment (also accepted: `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`). `GH_WASM_URL` is configuration for `gh.wasmURL`, not an exec variable; the example reads it from the environment and passes it into `createMjolnir`. Do not put the token in the command string. The AI SDK tool description says the same thing.

**Fetch and alarm.** Forward `POST` upgrades on `/api` to `mjolnir.handleFetch`. Implement `alarm()` and call `mjolnir.onContainerAlarm()`, or the container will not be destroyed on the idle timer (the platform inactivity timeout is only a backstop).

## What the tests cover

Routing (including mixed pipelines, wrappers, `bash -c`, dynamic words, parse errors, and `npm` / `npx` / `node` staying on the worker), the default command set and customisation, the `gh` module group, AI SDK tool wiring, and the container idle lifecycle (start, reuse, reset, destroy, in-flight alarm) with fakes. Constructing `WorkerShellBackend` and `ContainerBackend` is checked against the installed package.

`npm ci` is tested with a fake registry and an in-memory R2: a missing tarball is fetched, its integrity is checked, a second run does not fetch it again, a mismatch stores nothing, and the read-only mount serves the file without copying it into the workspace. An emulated `node` runs a broad `fs` script (sync, callback, promises, streams, `stat` / `lstat` / `readdir` / `mkdir` / `rm` / `rename` / `symlink` / `readlink` / `realpath` / `access` / `watch`, and `EROFS` on the mount) against that workspace; the journal is applied and a later just-bash `cat` sees the write. The same script runs on the QuickJS backend, including a sync read that sees a write made from outside the process between two `readFileSync` calls. A Miniflare Worker Loader runs the V8 snapshot runner, proves `WebAssembly.Suspending` / `WebAssembly.promising` with no extra compatibility flag, and runs the QuickJS isolate: a sync read suspends, the parent changes the bytes, and a second command on the same `get` id sees the warm isolate. `process.exit` codes, `child_process.exec` routed through the shell, `spawnSync` returning `ENOSYS`, `npm run` bin rewriting, container fallback, and `npx` from the cache are covered the same way.

One test loads that runtime through Miniflare's Worker Loader, which is the same binding wrangler exposes as `worker_loaders`. It runs a script in the isolate, checks the write journal, and checks `EROFS`. The workerd binary shipped with the installed Miniflare accepts compatibility dates through `2025-12-10`, so that test pins the date there. `createMjolnir`'s `runNode` uses `2026-06-17`, matching the example worker. A real container and a running `computerd` are not part of the test run.

## Limitations

- The router sees static command words. `` $cmd ``, `source`, and `bash script.sh` go to the container even when the hidden script would have been fine on the worker.
- `python` on the worker is `@cloudflare/computer`'s just-bash python, not the image's CPython. Remove `python` when a script needs the system interpreter or native modules; it then runs in the container.
- Worker `npm ci` does not run install scripts and does not copy `node_modules` into the workspace. The container does not see the read-only mount. Remove `npm` (or pass `node: false`) when a script needs the image's npm.
- `node` on the worker is the Dynamic Worker runtime described above, not the image's Node binary. The module graph stops at 60 MiB. Sync `child_process` is `ENOSYS`.
- `git` on the worker is the workspace git client (clone, status, diff, log, and the rest of that CLI), not a git binary. Removing `git` sends it to the container's git.
- `gh` on the worker cannot spawn git, log in through a browser, or run extensions. See the [wasm README](https://github.com/asgrdco/gh-cli/blob/trunk/wasm/README.md).
- Files outside `/workspace`, and paths matched by `containerOptions.ignore`, are not shared.
- The host bundle includes the `curl`, `jq`, and `python` module groups, plus the `npm` / `node` command module, because the choice to load them is made at runtime. The Dynamic Worker only receives the groups that are actually enabled.
