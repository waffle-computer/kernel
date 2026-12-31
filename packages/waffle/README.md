# @waffle-os/runtime

Waffle is a POSIX and WASI kernel for WebAssembly programs in the browser.

The source tree is between two kernels. The quick start needs program catalogs, which the new one doesn't have yet. [Release status](https://github.com/waffle-computer/kernel/blob/main/docs/status.md) lists what works now.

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

Create one runtime and run `grep` from a published [program release](https://github.com/waffle-computer/kernel/blob/main/docs/program-release.md) in `app.ts`:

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

Keep the `prepared` receipt: without it, Waffle rejects the released file with `ENOEXEC`.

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
