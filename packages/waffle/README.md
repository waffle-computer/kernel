# @waffle-os/runtime

Waffle is a POSIX and WASI kernel for WebAssembly programs in the browser.

Use one runtime per page. Runtime @@RUNTIME@@ has a new kernel, and [release status](https://github.com/waffle-computer/kernel/blob/main/docs/status.md) lists what it can't do yet.

## Install

```sh
bun add @waffle-os/runtime
```

## Quick start (Vite)

Enable the Waffle Vite plugin in `vite.config.ts` for automatic COOP/COEP/CORP headers and Workers that need no copying:

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

[Compile the hello example](https://github.com/waffle-computer/kernel/blob/main/docs/guides/run-a-wasi-program.md#compile-a-guest) to `public/hello.wasm`. Run it from your app's entry module in a browser with JSPI.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"

const tools = defineProgramPackage({
  name: "hello",
  programs: [{ path: "/usr/bin/hello", wasm: new URL("/hello.wasm", location.href) }],
})
const runtime = createRuntime({ programs: { onDemand: [tools] } })
try {
  await runtime.programs.ready
  const { stdout, exit } = await runtime.run("/usr/bin/hello")
  console.log(new TextDecoder().decode(stdout.bytes).trimEnd(), exit)
} finally {
  await runtime.dispose()
}
```

The example prints `hello from a guest`. The program deliberately exits with code 7. To run `grep`, Bash or Git, take them from [a published program release](https://github.com/waffle-computer/kernel/blob/main/docs/getting-started.md#4-run-a-released-program).

Without Vite, [build the runtime's Workers into a folder](https://github.com/waffle-computer/kernel/blob/main/docs/guides/bundlers.md#without-vite) and name it with `createRuntime({ files: "./runtime/" })`.

## Entry points

| Subpath | Purpose |
| --- | --- |
| `@waffle-os/runtime` | `createRuntime()`, `probeRuntimeSupport()`, filesystem, `run()` and `spawn()` |
| `@waffle-os/runtime/vite` | Vite plugin for isolation headers and worker bundling |
| `@waffle-os/runtime/workspaces` | Erase a damaged workspace, and share one between tabs |
| `@waffle-os/runtime/programs` | `installPrograms()`, `defineProgramPackage()`, custom program catalogs |
| `@waffle-os/runtime/preview` | Separate-origin preview router, authenticated host relay, and service-worker activation helper |
| `@waffle-os/runtime/workers/*` | Browser entries for `display`, `media` and `audio-worklet` |
| `@waffle-os/runtime/tooling` | Prepare and package programs in a build, and install the [Rust SDK](https://github.com/waffle-computer/kernel/blob/main/docs/sdk/rust.md) |

## Links

[Getting started](https://github.com/waffle-computer/kernel/blob/main/docs/getting-started.md) · [Docs](https://github.com/waffle-computer/kernel/blob/main/docs/README.md) · [Release status](https://github.com/waffle-computer/kernel/blob/main/docs/status.md) · [Website](https://waffleos.dev/)
