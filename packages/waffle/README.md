# @waffle-os/runtime

Waffle is a POSIX and WASI kernel for WebAssembly programs in the browser and Node.js.

## Install

```sh
bun add @waffle-os/runtime @waffle-os/base
```

## Quick start (Vite)

Enable the Waffle Vite plugin in `vite.config.ts` for automatic COOP/COEP/CORP headers and single-file WebKit-safe workers:

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

Create one runtime and run a WASI command in `app.ts`:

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

## Entry points

| Subpath | Purpose |
| --- | --- |
| `@waffle-os/runtime` | `createRuntime()`, `probeRuntimeSupport()`, filesystem, `spawn()` / `run()`, signals, memory budgets |
| `@waffle-os/runtime/vite` | Vite plugin for isolation headers and worker bundling |
| `@waffle-os/runtime/workspaces` | Create, list, open, take over, remove, export and import OPFS workspaces without loading `runtime.ts` |
| `@waffle-os/runtime/programs` | `installPrograms()`, `defineProgramPackage()`, custom program catalogs |
| `@waffle-os/runtime/preview` | Page-side preview router for in-tab guest HTTP servers |
| `@waffle-os/runtime/preview/sw` | DOM-free Service Worker preview bridge |
| `@waffle-os/runtime/network` | Standalone lazy Rust `wasm32` network module loader and `NetConnect` types |
| `@waffle-os/runtime/workers/*` | Browser entries for `fs`, `process-owner`, `preview1`, `notification` and `display` |
| `@waffle-os/runtime/adapter/node` | `nodeWorkers()` factories for Node.js |

## Links

[Getting started](https://github.com/waffle-computer/kernel/blob/main/docs/getting-started.md) · [Docs](https://github.com/waffle-computer/kernel/blob/main/docs/README.md) · [Release status](https://github.com/waffle-computer/kernel/blob/main/docs/status.md) · [Website](https://waffleos.dev/)
