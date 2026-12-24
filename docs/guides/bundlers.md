# Bundlers and production headers

Vite apps use the `waffle()` plugin from `@waffle-os/runtime/vite` in development and preview. For `Bun.build`, `esbuild`, or production hosting, configure the cross-origin isolation headers on your server and pass explicit worker URLs when your bundler does not bundle `new Worker(new URL(..., import.meta.url))` from inside `node_modules`.

## Production isolation headers

Waffle runs guest WASI calls synchronously inside module workers using `SharedArrayBuffer`. Your production host must serve the page over HTTPS or `localhost` with these three headers on every document and worker response, including `304 Not Modified` responses for Safari:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`

Opening a page over `file://` fails because local file URLs carry no HTTP headers. When `crossOriginIsolated` is `false`, `createRuntime()` throws `Page runtime requires SharedArrayBuffer and cross-origin isolation`.

### Checking browser support before booting

In Vite or another bundler that rewrites `new Worker(new URL(..., import.meta.url))` inside `node_modules`, call `probeRuntimeSupport()` to run a live module-worker and `SharedArrayBuffer` check:

```ts
import { probeRuntimeSupport } from "@waffle-os/runtime"

const support = await probeRuntimeSupport()
if (!support.worker || !support.sharedArrayBuffer) {
  throw new Error("Cross-origin isolation and module workers are required")
}
```

In manual non-Vite builds such as `Bun.build` or `esbuild`, `probeRuntimeSupport()` cannot load its internal probe worker and returns `{ worker: false, sharedArrayBuffer: false }` even on an isolated page. Check isolation directly on the page instead:

```ts
if (
  !globalThis.crossOriginIsolated ||
  typeof SharedArrayBuffer !== "function" ||
  typeof Worker !== "function"
) {
  throw new Error("Cross-origin isolation, SharedArrayBuffer, and Worker are required")
}
```

## Non-Vite bundlers

When your bundler does not rewrite internal `new Worker(new URL(..., import.meta.url))` calls inside `@waffle-os/runtime`, build Waffle's worker entry points separately and pass their served URLs through `createRuntime({ workers })`.

| `workers` key  | Entry point                                | When you need it                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fs`           | `@waffle-os/runtime/workers/fs`            | Always. Owns the shared-memory filesystem.                                                                                                                                                                                                     |
| `processOwner` | `@waffle-os/runtime/workers/process-owner` | Owns the process table for command launches.                                                                                                                                                                                                   |
| `preview1`     | `@waffle-os/runtime/workers/preview1`      | Whenever calling `runtime.run()` or `runtime.spawn()` for WASI commands.                                                                                                                                                                       |
| `notification` | `@waffle-os/runtime/workers/notification`  | Required alongside `preview1` for every built-in Preview 1 launch. Relays readiness wakeups such as `poll_oneoff`.                                                                                                                             |
| `display`      | `@waffle-os/runtime/workers/display`       | When calling `runtime.display()` for display or WebGPU surfaces. Build with code splitting (`--splitting`) to keep WebGPU replay lazy-loaded. With `waffle()` in Vite, leave this key unset: the runtime's own display Worker loads it lazily. |

Each of the five service keys accepts a URL string, a `URL` or a factory
that returns a fresh worker. For OPFS, a custom `fs` URL also serves the
I/O worker at the same URL with the `#opfs-io` fragment. If `fs` is a
factory, supply a separate `workers.opfsIo` factory. Both can use the
same bundled `fs` entry.

```ts
const workers = {
  fs: () => new Worker("/fs-worker.js", { type: "module" }),
  opfsIo: () => new Worker("/fs-worker.js#opfs-io", { type: "module" }),
}
```

Add the process entries below if this runtime also runs commands. On
[Node](../getting-started.md#run-on-node), use `nodeWorkers()`.

### Example with `Bun.build`

Create thin worker entry files for the services you use. Running WASI commands requires `fs`, `processOwner`, `preview1` and `notification`.

```ts
// fs-worker.ts
import "@waffle-os/runtime/workers/fs"
```

```ts
// process-owner-worker.ts
import "@waffle-os/runtime/workers/process-owner"
```

```ts
// preview1-worker.ts
import "@waffle-os/runtime/workers/preview1"
```

```ts
// notification-worker.ts
import "@waffle-os/runtime/workers/notification"
```

Pass their served URLs to `createRuntime()`. The program packages on npm [don't run on the current runtime](../status.md). Until newer ones are published, define a package from a program release, as the [quickstart](../getting-started.md) does. Programs from a release load from its URL, so the copy step below is only for packages that bring their own `.wasm` files:

```ts
// app.ts
import { createRuntime } from "@waffle-os/runtime"
import { base } from "@waffle-os/base"

const runtime = createRuntime({
  programs: { onDemand: [base] },
  workers: {
    fs: "/fs-worker.js",
    processOwner: "/process-owner-worker.js",
    preview1: "/preview1-worker.js",
    notification: "/notification-worker.js",
  },
})
```

Bundle the app and worker entries into your static output directory, then copy each program `.wasm` binary from `@waffle-os/base` into `./public/dist/`:

```sh
bun build ./app.ts ./fs-worker.ts ./process-owner-worker.ts ./preview1-worker.ts ./notification-worker.ts --outdir ./public --target browser --splitting
bun -e '
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { base } from "@waffle-os/base";

mkdirSync("./public/dist", { recursive: true });
for (const program of base.programs) {
  if (!("wasm" in program) || !program.wasm) continue;
  const source = fileURLToPath(program.wasm);
  copyFileSync(source, join("./public/dist", basename(source)));
}
'
```

`Bun.build` leaves each package's `new URL("../dist/<name>.wasm", import.meta.url)` expression in the bundle and does not emit the `.wasm` files. Reading `base.programs` resolves each transitive family's `.wasm` file under both hoisted and isolated `node_modules` linkers and copies it into `./public/dist/` so `/dist/<name>.wasm` serves under `./public` with the same isolation headers.

Serve the output with the [isolation headers](#production-isolation-headers).
A missing script must return an error. Returning the app HTML for a worker
URL causes a module MIME error.

## Vite plugin options

`waffle()` from `@waffle-os/runtime/vite` accepts two optional flags:

- `isolationHeaders: false` disables dev and preview header injection when your proxy sets them.
- `excludeOptimizeDeps: [...]` appends extra package names to Vite's `optimizeDeps.exclude` list alongside Waffle packages.

`waffle()` also builds each Worker, including your app's own, as one ES module file. Every command and fork child starts a new Worker, as a thread does when its process has no idle one. A split Worker would load its chunks again in stages. The display service that the runtime starts is the exception: it starts once per page and keeps its chunks, so WebGPU replay loads only when a guest opens the GPU. `@waffle-os/runtime/workers/display` builds as one file, so you can also inline it with `?worker&inline`.

The Worker that runs programs leaves its GPU, audio and media code in more files, each with a content hash. The Worker requests the GPU file when a program first uses the graphics card. If that file is missing or the request fails, the program's call returns `-EIO` and its next call tries again. A program that has or imports an audio or media device requests `audio-guest` or `media-guest` before it starts. If one of these is missing, the program does not start, and the runtime keeps working. Deploy these files with the rest of the build.

A Worker that you inline with `@waffle-os/runtime/workers/preview1?worker&inline` keeps the device code inside, because it has no files beside it. So does a Worker of your own that imports `@waffle-os/runtime/workers/preview1`.

Serve the content-hashed Worker files with `Cache-Control: public, max-age=31536000, immutable`. Browsers then reuse them, and a repeated command makes no network requests. Under `no-store` every new Worker downloads its file again, so a command that forks costs two requests. A program that uses a device then costs one more for each device file.

See [Troubleshooting](../troubleshooting.md) for startup errors and worker boot failures.

## Recover from a missing asset

Publish immutable chunks, workers and Wasm before the HTML that references
them. Retain the full set while an old page could still request its first
lazy import. A cached page may never have fetched the process service.

`wafflify.wasm` is one of these files. The first `fork` downloads it, so its
absence shows only once a program forks. Listen with
[`onError`](../runtime-startup.md#files-that-fail-to-load-later) to tell an
outdated page from a dropped connection.

The [load recovery example](../examples/asset-load-recovery.ts) exports
`createLoadRecovery` and `observeWorkerEntry`. Copy it into the app.

1. Observe `filesystem.onStateChange` before startup. For custom workers,
   attach an error listener before posting work and keep it until readiness.
   Wrap lazy imports with `load()`. It reports the first failure and rethrows.
2. Display the failed operation. Offer a copy or export action and let the
   user choose whether to reload. A guest exit alone says nothing about
   the availability of a script.
3. In `preserve()`, pause writers, save editor buffers and await
   `runtime.filesystem.flush()`. Export memory-backed data separately.
   If saving fails, keep the page open with the buffers available.
4. Call `reload()` on explicit request. It coalesces calls and records a
   verified `sessionStorage` guard after preservation. A previous attempt or
   unavailable guard returns `"blocked"`. Keep the guard across reloads.
   The example never replays a command.
