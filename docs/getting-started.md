# Getting started

Add Waffle to a Vite app, write a file to its shared filesystem, and run a WASI command from `@waffle-os/base`.

The browser example ran with `@waffle-os/runtime@0.0.179` and
`@waffle-os/base@0.0.25`. Later sections describe this checkout. See
[release status](status.md) before mixing published commands and source builds.

## 1. Install

```sh
bun add @waffle-os/runtime @waffle-os/base
```

## 2. Add the Vite plugin

Add `waffle()` to `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs, excludes Waffle packages from `optimizeDeps`, and bundles workers into single files for WebKit.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";
export default defineConfig({ plugins: [waffle()] });
```

## 3. Boot a runtime and run a command

Create one runtime per page with `createRuntime()`. Programs in `@waffle-os/base` install as markers and fetch or compile on first run.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({ programs: { onDemand: [base] } });

try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit);
} finally {
  await runtime.dispose();
}
```

This logs `hello from waffle` and `{ kind: "exited", code: 0, status: 0 }`.

In an app, keep the runtime while users work. Dispose it when the page no longer
needs it. This example ends the session as soon as the command finishes.

## Persistence and browser support

The default filesystem lives in memory and resets on reload. Pass `filesystem: { storage: "opfs", name: "my-workspace" }` for OPFS persistence across reloads, covered in [Persist the filesystem](guides/persist-the-filesystem.md). Call `await probeRuntimeSupport()` from `@waffle-os/runtime` before booting to check module worker and `SharedArrayBuffer` support. Pass `{ jspi: true }` to probe JSPI too. The probe does not select an execution mode.

## Non-Vite bundlers and production headers

For `Bun.build`, `esbuild`, or production hosting, see [Bundlers and production headers](guides/bundlers.md) for explicit `@waffle-os/runtime/workers/*` entries and cross-origin isolation headers.

## Run on Node

On Node 26, pass `nodeWorkers()` to `createRuntime` and use memory storage.
See [Run Waffle on Node](guides/node-host.md) for setup, shutdown and Linux host directory mounts.

## Next steps

- [Run an installed Wasm command](guides/run-an-installed-command.md): stream stdin and stdout, send signals, and set deadlines.
- [Persist the filesystem](guides/persist-the-filesystem.md): persist files across reloads.
- [Programs and userland](programs.md): browse `@waffle-os/base` and opt-in packages such as `git-wasi`, `python`, `jq`, `awk`, and `bsdtar`.
- [How Waffle works](concepts.md), [Architecture and package map](architecture.md), [Host ABI](host-abi.md), and [Troubleshooting](troubleshooting.md).
