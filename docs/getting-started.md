# Getting started

Add Waffle to a Vite app, write a file to its shared filesystem, and run a WASI command from a published program release.

On 2026-12-23 this example ran in Chromium, Firefox and WebKit with
`@waffle-os/runtime@0.0.212` and the `programs-v0.0.43` release. Later sections describe this
checkout. See [release status](status.md) before mixing published commands and source builds.

## 1. Install

```sh
bun add @waffle-os/runtime
```

## 2. Add the Vite plugin

Add `waffle()` to `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs, excludes Waffle packages from `optimizeDeps`, and builds each Worker as one file.

You copy no files. Vite finds the runtime's Workers and `wafflify.wasm` in the package, and the page loads each when it needs it.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";
export default defineConfig({ plugins: [waffle()] });
```

## 3. Boot a runtime and run a command

Create one runtime per page with `createRuntime()`. This one takes `grep` from a [program release](program-release.md). The program installs as a marker, and Waffle downloads and compiles it on first run.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";

const release = "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/";
const catalog = await (await fetch(new URL("catalog.json", release))).json();
const [grep] = catalog.families.find((family: { name: string }) => family.name === "grep").programs;
const tools = defineProgramPackage({
  name: "grep",
  programs: [{ path: grep.path, wasm: new URL(grep.wasm, release), prepared: grep.prepared }],
});

const runtime = createRuntime({ programs: { onDemand: [tools] } });

try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit);
} finally {
  await runtime.dispose();
}
```

This logs `hello from waffle` and `{ kind: "exited", code: 0, status: 0 }`.

Pass the catalog's `prepared` receipt with each program. Without it, Waffle rejects the released
file with `ENOEXEC`. Don't add `@waffle-os/base` from npm: its
latest version, 0.0.25, was built for an older runtime.

This example trusts the release server. In production, pin the SHA-256 of `catalog.json` and check
it before you parse the file, then check the host interface and each file's size and hash. See
[the release format](program-release.md#release-format-waffle-program-release5). A receipt from an
unchecked catalog doesn't prove where the catalog came from.

In an app, keep the runtime while users work. Dispose it when the page no longer
needs it. This example ends the session as soon as the command finishes.

## Persistence and browser support

The default filesystem lives in memory and resets on reload. Pass `filesystem: { storage: "opfs", name: "my-workspace" }` for OPFS persistence across reloads, covered in [Persist the filesystem](guides/persist-the-filesystem.md). Call `await probeRuntimeSupport()` from `@waffle-os/runtime` before booting to check module worker and `SharedArrayBuffer` support. Pass `{ jspi: true }` to probe JSPI too. The probe does not select an execution mode.

## Other bundlers and production headers

`Bun.build` and `esbuild` don't make the runtime's Workers. Build them into a folder and name it with `createRuntime({ files: "./runtime/" })`. [Bundlers and production headers](guides/bundlers.md#without-vite) has the commands, and the headers that your own server has to send.

If a start fails with `cannot load` and an address, a Worker's file is missing there: see [Troubleshooting](troubleshooting.md#cannot-load-and-the-address-of-a-worker).

## Run on Node

On Node 26 and in Bun, call `createRuntime()` without options. Files are in memory.
See [Run Waffle on Node or Bun](guides/node-host.md) for programs, the end of a runtime and what differs from a page.

## Next steps

- [Run an installed Wasm command](guides/run-an-installed-command.md): stream stdin and stdout, send signals, and set deadlines.
- [Persist the filesystem](guides/persist-the-filesystem.md): persist files across reloads.
- [Programs and userland](programs.md): browse `@waffle-os/base` and opt-in packages such as `git-wasi`, `python`, `jq`, `awk`, and `bsdtar`.
- [How Waffle works](concepts.md), [Architecture and package map](architecture.md), [Host ABI](host-abi.md), and [Troubleshooting](troubleshooting.md).
