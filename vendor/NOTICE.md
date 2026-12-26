# Vendored third-party code

## gh worker runtime

`vendor/gh-cli/` is the just-bash / WorkerShellBackend integration from
[asgrdco/gh-cli](https://github.com/asgrdco/gh-cli) at commit
`4878a796b29d86933de3d7f00e27570d0e9d0169` (`wasm/computer/src`: `command.js`,
`run.js`, `gofs.js`, `memfs.js`, `path.js`).

License: MIT. Copyright (c) 2019 GitHub Inc. and the asgrdco gh-cli authors.
See that repository's `LICENSE`.

`src/gh/shell.ts` is adapted from `wasm/computer/src/shell.js` in the same commit.
It registers `gh` on `@cloudflare/computer`'s `WorkerShellBackend` by replacing
`shell.js` with a subclass. The wasm binary is not vendored. The host fetches
it and the Worker Loader compiles `{ wasm: ArrayBuffer }` for an on-demand
Dynamic Worker.

## Go wasm_exec.js

`vendor/wasm/wasm_exec.js` is `lib/wasm/wasm_exec.js` from Go `go1.27.5`, the
toolchain in gh-cli's `go.mod` (`toolchain go1.27.5`). The `gh` worker
patches `fs.writeSync` so writes go through `globalThis.fs`.

License: BSD-3-Clause. Copyright 2018 The Go Authors.
https://github.com/golang/go/blob/go1.27.5/LICENSE
