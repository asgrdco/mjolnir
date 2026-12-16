# @asgrd/mjolnir

A small wrapper around [`@cloudflare/computer`](https://github.com/cloudflare/computer) that gives an agent one workspace and one bash tool.

Commands just-bash can run stay on a [Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/) (`WorkerShellBackend`). Anything else runs on the container backend for the **same** workspace, so the files are shared. The worker shell comes with `git`, `curl`, `jq`, `python`, and [`gh`](https://github.com/asgrdco/gh-cli).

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

The worker shell always has just-bash's core commands (`cat`, `grep`, `sed`, `awk`, `ls`, …), the shell builtins just-bash implements (`cd`, `export`, `test`, …), and the host commands `git`, `assets`, and `artifacts`. On top of that, mjolnir loads the `curl`, `jq`, and `python` groups from `@cloudflare/computer/shell/*`, and registers `gh`.

```ts
createMjolnir({
  // ...
  commands: {
    // Drop a default. `python` and `python3` are one feature: removing
    // either drops both, and those scripts then run on the container.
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
| Any command is outside the set, including inside `$()`, process substitution, `if`, or `{ }` | `cat notes.md \| npm test` | `unsupported-command` |
| The command word is not a literal | `$cmd install` | `dynamic-command` |
| `bash` / `sh` runs a file, or `source` / `.` reads one | `bash script.sh` | `dynamic-command` |
| `bash -c`, `sh -c`, or `eval` hides a script that itself needs the container | `bash -lc 'npm test'` | `unsupported-command` |
| just-bash cannot parse it | an unmatched quote | `parse-error` |

`env`, `timeout`, `xargs`, `exec`, `command`, and `builtin` are unwrapped far enough to see the command they run. `command -v npm` counts as `npm`, because the worker would otherwise report it missing. `time npm test` is just `npm` (the parser drops `time`).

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

**Worker Loader.** The shell is minted through this binding.

```jsonc
"worker_loaders": [{ "binding": "LOADER" }]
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

The image has to run `computerd`. [`example/Dockerfile`](example/Dockerfile) copies it from `ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.5` (the same version as the `@cloudflare/computer` peer) onto Debian with `git`, `curl`, `jq`, `python3`, and Node. Add anything else your agents run on the container there.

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

Routing (including mixed pipelines, wrappers, `bash -c`, dynamic words, parse errors), the default command set and customisation, the `gh` module group, AI SDK tool wiring, and the container idle lifecycle (start, reuse, reset, destroy, in-flight alarm) with fakes. Constructing `WorkerShellBackend` and `ContainerBackend` is checked against the installed package.

Real containers, a real Dynamic Worker, and a running `computerd` are not part of the test run. `WorkerShellBackend` needs a Worker Loader, and the container needs the Cloudflare runtime.

## Limitations

- The router sees static command words. `` $cmd ``, `source`, and `bash script.sh` go to the container even when the hidden script would have been fine on the worker.
- `python` on the worker is `@cloudflare/computer`'s just-bash python, not the image's CPython. Remove `python` when a script needs the system interpreter or native modules; it then runs in the container.
- `git` on the worker is the workspace git client (clone, status, diff, log, and the rest of that CLI), not a git binary. Removing `git` sends it to the container's git.
- `gh` on the worker cannot spawn git, log in through a browser, or run extensions. See the [wasm README](https://github.com/asgrdco/gh-cli/blob/trunk/wasm/README.md).
- Files outside `/workspace`, and paths matched by `containerOptions.ignore`, are not shared.
- The host bundle includes the `curl`, `jq`, and `python` module groups because the choice to load them is made at runtime. The Dynamic Worker only receives the groups that are actually enabled.
