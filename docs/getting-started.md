# Getting started

Run a small WASI command in a Vite app. You need a browser with module
Workers, shared memory and WebAssembly JavaScript Promise Integration (JSPI).
Check [release status](status.md) if you have programs built for an earlier kernel.

## 1. Install

```sh
bun add @waffle-os/runtime
```

## 2. Add the Vite plugin

Add `waffle()` to `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs, excludes Waffle packages from `optimizeDeps`, and builds each Worker as one file.

You copy no files. Vite finds the runtime's Workers and Wasm modules in the package. Every start loads the kernel, `kernel.wasm`, and the page loads the others when it needs them.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";
export default defineConfig({ plugins: [waffle()] });
```

## 3. Run a command

[Compile the hello example](guides/run-a-wasi-program.md#compile-a-guest)
with WABT. Put the result at `public/hello.wasm`. The Vite server will serve it
at `/hello.wasm`. Put this code in the app's entry module.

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

The example prints `hello from a guest`. The program deliberately exits with code 7.

The page installs the name at startup. Waffle fetches and compiles the bytes
when the program first runs. This example uses an ordinary WASI module.
For a program prepared with Wafflify, include the build's `prepared` receipt.
[Match the program release to the runtime](reference/compatibility.md)
and verify its catalog before trusting a receipt.

In an app, keep the runtime while users work. Dispose it when the page no longer
needs it. This example ends the session as soon as the command finishes.

## Persistence and browser support

The default filesystem lives in memory and resets on reload. Pass `filesystem: { storage: "opfs", name: "my-workspace" }` for OPFS persistence across reloads, covered in [Persist the filesystem](guides/persist-the-filesystem.md). Use [`probeRuntimeSupport({ jspi: true })`](guides/bundlers.md#checking-browser-support-before-booting)
before startup to check `worker`, `sharedArrayBuffer` and `jspi`.

## Other bundlers and production headers

`Bun.build` and `esbuild` don't make the runtime's files. Put the Workers and the Wasm modules into a folder and name it with `createRuntime({ files: "./runtime/" })`. [Bundlers and production headers](guides/bundlers.md#without-vite) has the commands, and the headers that your own server has to send.

If a start fails and names an address, a file of the runtime is missing there. See Troubleshooting for [the kernel](troubleshooting.md#could-not-load-and-the-address-of-kernelwasm) and [a Worker](troubleshooting.md#cannot-load-and-the-address-of-a-worker).

## Run on Node

On Node 26 and in Bun, call `createRuntime()` without options. Files are in memory.
See [Run Waffle on Node or Bun](guides/node-host.md) for programs, the end of a runtime and what differs from a page.

## Next steps

- [Run an installed Wasm command](guides/run-an-installed-command.md): stream stdin and stdout, send signals, and set deadlines.
- [Persist the filesystem](guides/persist-the-filesystem.md): persist files across reloads.
- [Programs and userland](programs.md): browse `@waffle-os/base` and opt-in packages such as `git-wasi`, `python`, `jq`, `awk`, and `bsdtar`.
- [How Waffle works](concepts.md), [Architecture and package map](architecture.md), [Host ABI](host-abi.md), and [Troubleshooting](troubleshooting.md).
