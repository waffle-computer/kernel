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

If Vite's template made your app with TypeScript, change these three options in `tsconfig.app.json`,
or in `tsconfig.json` if the app has no such file. Leave the others as they are.

```json
{
  "compilerOptions": {
    "lib": ["ES2024", "DOM"],
    "noUnusedLocals": false,
    "erasableSyntaxOnly": false
  }
}
```

The package gives TypeScript its source, which the template's own values refuse. `bun run build` checks the types
first and would stop there.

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
The programs of a [program release](#4-run-a-released-program) are prepared.

In an app, keep the runtime while users work. Dispose it when the page no longer
needs it. This example ends the session as soon as the command finishes.

## 4. Run a released program

A [program release](program-release.md) has `grep`, Bash, Git, Python and others, already prepared.
On 2027-01-02 this example ran in Chromium, Firefox and WebKit with `@waffle-os/runtime@0.0.215`
and `programs-v0.0.44`. [Match the two](reference/compatibility.md) when you use other versions.
This module replaces the one from section 3.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"

const release = "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.44/"
const catalog = await (await fetch(new URL("catalog.json", release))).json()
const packages = ["grep", "bash"].map((name) => {
  const [program] = catalog.families.find((family: { name: string }) => family.name === name).programs
  const copies = program.copies.map((file: { wasm: string }) => new URL(file.wasm, release).href)
  return defineProgramPackage({
    name,
    programs: [
      {
        path: program.path,
        wasm: new URL(program.wasm, release),
        prepared: { ...program.prepared, copies },
      },
    ],
  })
})
const runtime = createRuntime({ programs: { onDemand: packages } })
try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n")
  const { stdout, exit } = await runtime.run("/usr/bin/bash", [
    "-c",
    "grep waffle /hello.txt | grep hello",
  ])
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit)
} finally {
  await runtime.dispose()
}
```

This logs `hello from waffle` and an exit with code 0. Pass the catalog's `prepared` receipt with each
program. Without it, Waffle rejects the released file with `ENOEXEC`.

The `copies` are files that a forked process needs. Bash and Git have some, and `grep` has none.
If you leave out the `copies` property, the page makes the copies itself, and the first fork takes longer.
Don't pass an empty list for a program that has some: Waffle refuses it.

The example trusts the release server. In production, pin the SHA-256 of `catalog.json` and check it
before you parse the file. Then check the host interface and each file's size and hash, as in
[the release format](program-release.md#release-format-waffle-program-release6).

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
