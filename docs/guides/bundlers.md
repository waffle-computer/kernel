# Bundlers and production headers

The runtime loads its Workers and Wasm modules from your server. A Vite app needs only `waffle()` from `@waffle-os/runtime/vite`, which also sends the isolation headers in dev and preview. With another build tool, see [which files you have to serve](#without-vite). In production, your own server sends the headers.

## Production isolation headers

Waffle runs guest WASI calls synchronously inside module workers using `SharedArrayBuffer`. Your production host must serve the page over HTTPS or `localhost` with these three headers on every document and worker response, including `304 Not Modified` responses for Safari:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`

Opening a page over `file://` fails because local file URLs carry no HTTP headers. When `crossOriginIsolated` is `false`, `createRuntime()` throws `Page runtime requires SharedArrayBuffer and cross-origin isolation`.

### Content Security Policy

The page compiles the kernel, and its Workers compile programs. If your site sends a `Content-Security-Policy` with a `script-src` or a `default-src`, it has to allow WebAssembly. This is the narrowest way:

```http
Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'
```

`'wasm-unsafe-eval'` allows WebAssembly and no `eval` of JavaScript. A policy that has `'unsafe-eval'` already allows both. Send it with the page and with the Worker scripts, because a Worker goes by the policy that comes with its own script. Only `runner.js` needs [another policy](program-adapters.md#send-this-header-with-the-runner).

If the page itself may not compile WebAssembly, the start fails with a `RuntimeFileError` whose `reason` is `FORBIDDEN`. Loading the page again doesn't help. If only the policy of a Worker's script forbids it, the start fails with that Worker's own error, such as `Worker 0: Uncaught CompileError` and the browser's words.

### Checking browser support before booting

In Vite or another bundler that makes files from `new Worker(new URL(..., import.meta.url))` inside `node_modules`, call `probeRuntimeSupport()` to run a live module-worker and `SharedArrayBuffer` check:

```ts
import { probeRuntimeSupport } from "@waffle-os/runtime";

const support = await probeRuntimeSupport({ jspi: true });
if (!support.worker || !support.sharedArrayBuffer || !support.jspi) {
  throw new Error("Waffle needs cross-origin isolation, module Workers and JSPI");
}
```

In builds with `Bun.build` or `esbuild`, `probeRuntimeSupport()` cannot load its internal probe worker and returns `{ worker: false, sharedArrayBuffer: false }` even on an isolated page. Check isolation directly on the page instead:

```ts
if (
  !globalThis.crossOriginIsolated ||
  typeof SharedArrayBuffer !== "function" ||
  typeof Worker !== "function" ||
  !("Suspending" in WebAssembly) ||
  !("promising" in WebAssembly)
) {
  throw new Error("Cross-origin isolation, SharedArrayBuffer, Workers and JSPI are required");
}
```

## Compress Wasm files

Some servers skip `.wasm` when compressing responses. Serve these files with
`Content-Type: application/wasm` and enable Brotli or gzip for that type.

Open the browser's Network panel, disable the cache and reload. Run the command
that downloads the file. Select its `.wasm` response. If the request offered
`br` or `gzip` in `Accept-Encoding`, look for
[`Content-Encoding`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Encoding)
in the response. Without it the server sent the full file.
Compare the transferred size with the decoded size after changing the server.

## Without Vite

`createRuntime()` starts its Workers as `new Worker(new URL("…", import.meta.url), { type: "module" })` and finds its Wasm modules with `new URL("…", import.meta.url)`. A bundler that knows both forms, also for TypeScript inside `node_modules`, makes these files itself. You then set no option and copy nothing. This is tested with Vite only.

`Bun.build` and `esbuild` leave the addresses as they are, so the page would ask for files that nobody has made. Make the files yourself, put them in one folder, and name it:

```ts
const runtime = createRuntime({ files: "./runtime/" });
```

| File in the folder | Made from, in `@waffle-os/runtime` | Loaded |
| --- | --- | --- |
| `kernel.wasm` | `kernel/core/kernel.wasm`, unchanged | At every start. The page shares the compiled module with its Workers. |
| `kernel-lanes.wasm` | `kernel/core/kernel-lanes.wasm`, unchanged | For the first program that runs JavaScript in its Worker |
| `exchange.wasm` | `kernel/core/exchange.wasm`, unchanged | For the first program in a Worker that [maps a file](shared-memory-files.md) |
| `worker.js` | `kernel/worker/worker.ts` | At every start. It runs programs. |
| `disk-worker.js` | `kernel/page/disk-worker.ts` | At a start with saved files, or when files in memory need more room |
| `admission-worker.js` | `kernel/worker/admission/worker.ts` | For the first large program that no build has prepared |
| `lane-worker.js` | `kernel/lane/worker.ts` | For the first program that runs JavaScript in its Worker |
| `runner.js` | `kernel/lane/runner.ts` | For each such program. Your server has to send [a header](program-adapters.md#send-this-header-with-the-runner) with it. |
| `display-worker.js` | `browser/display/worker-entry.ts` | For the first picture on a canvas, or the first program that uses the graphics card |
| `wafflify.wasm` | `interrupt/wafflify.wasm`, unchanged | For the first `fork` of a program without its [copies for `fork`](../contributor/program-builds.md#make-the-copies-for-fork-in-the-build) |
| `programs/manifest.json` | Yours | At every start. It lists the programs that the system begins with. |

This builds all of them into `public/runtime/`, and the app beside it:

```sh
from=node_modules/@waffle-os/runtime
to=public/runtime
bun build app.ts --outdir public --target browser --splitting
bun build $from/kernel/worker/worker.ts --outfile $to/worker.js --target browser --minify
bun build $from/kernel/page/disk-worker.ts --outfile $to/disk-worker.js --target browser --minify
bun build $from/kernel/worker/admission/worker.ts --outfile $to/admission-worker.js --target browser --minify
bun build $from/kernel/lane/worker.ts --outfile $to/lane-worker.js --target browser --minify
bun build $from/kernel/lane/runner.ts --outfile $to/runner.js --target browser --minify
bun build $from/browser/display/worker-entry.ts --outfile $to/display-worker.js --target browser --minify
cp $from/kernel/core/kernel.wasm $from/kernel/core/kernel-lanes.wasm $from/kernel/core/exchange.wasm $to/
cp $from/interrupt/wafflify.wasm $to/
mkdir -p $to/programs
echo '{ "programs": [] }' > $to/programs/manifest.json
```

- **A classic script always needs `files`.** That is what `esbuild` makes when you name no format. Such a script has no `import.meta.url`, so without `files` the start fails with a `TypeError` about an invalid URL.
- **The list of programs has to be there,** also when it is empty. A start with `files` fails without it. A page without `files` has no such list and doesn't ask for one. An entry is `{ "id": "cat", "path": "/usr/bin/cat", "aliases": [] }`, and its program lies beside the list as `programs/cat.wasm`. Programs that you [install](install-program-packages.md) aren't in it.
- **A relative folder** begins at the page's address. For one beside a module, give `new URL("./runtime/", import.meta.url)`. For the root of the site, give `"/"`.
- **The folder has to be on the page's own origin.** A browser starts no Workers from another one, so `createRuntime()` throws a `TypeError` for a folder on a CDN.
- **The names stay the same in every version.** If browsers may keep the files for long, give each version a folder of its own.
- **Build the folder again with every update** of `@waffle-os/runtime`. The page and its Workers have to be from the same version.
- **Single Workers** can come from elsewhere, or from a function that makes one: the option `workers` takes `program`, `disk`, `lanes`, `runner` and `display`.

On [Node and Bun](node-host.md), leave out `files` and `workers`.

Serve the output with the [isolation headers](#production-isolation-headers). Some servers skip compression for `.wasm` files. Enable gzip or Brotli for `application/wasm` and check the `Content-Encoding` response header for `kernel.wasm`, which every start loads.

### When a file is missing

If `kernel.wasm` is missing, or isn't of the same build as the page, the start fails with a `RuntimeFileError` that has the file's address in `url`. After you put the right file there, the page can start again without a reload: `await runtime.dispose()` on the runtime that failed, then call `createRuntime()`. The browser's cache may have kept the wrong file or the server's error, and the second start goes past that. A service worker or a CDN can still answer with an old file. A `kernel-lanes.wasm` that is missing or of another build shows only when a program with an adapter starts. That program can't run, [`onError`](../runtime-startup.md#a-file-for-programs-with-an-adapter) gets the same kind of error, and other programs go on. The next program with an adapter asks the server for the file again, in the same runtime.

If the program Worker's or the disk Worker's file is missing, the start fails: `filesystem.ready()` and every other call reject with `cannot load`, and the address. Many servers answer an unknown address with the app's page, and the browser refuses to run that as a Worker. The error is the same. [Troubleshooting](../troubleshooting.md#cannot-load-and-the-address-of-a-worker) says what to do. An `exchange.wasm` that is missing or of another build shows only when a program [maps a file](../runtime-startup.md#a-file-for-shared-mappings), and a missing `wafflify.wasm` only when [a program forks](../troubleshooting.md#cannot-fork-or-fork-fails-with-eio).

## Vite plugin options

`waffle()` from `@waffle-os/runtime/vite` accepts two optional flags:

- `isolationHeaders: false` disables dev and preview header injection when your proxy sets them.
- `excludeOptimizeDeps: [...]` appends extra package names to Vite's `optimizeDeps.exclude` list alongside Waffle packages.

The dev server gives plain files such as `wafflify.wasm` only from folders that it knows. `waffle()` adds the runtime's own folder, so a linked package works, and one in a store that several apps share.

`waffle()` also builds each Worker, including your app's own, as one ES module file. What such a file exports stays, so an app can name a program's [adapter](program-adapters.md) with `./adapter.ts?worker&url`. The runtime starts Workers again and again, and a split one would load its chunks in stages each time. The display service that the runtime starts is the exception: it starts once per page and keeps its chunks, so WebGPU replay loads only when a guest opens the GPU. `@waffle-os/runtime/workers/display` builds as one file, so you can also inline it with `?worker&inline`.

Serve the content-hashed Worker files with `Cache-Control: public, max-age=31536000, immutable`. Browsers then reuse them, and a new Worker can reuse a cached script. Under `no-store` every new Worker downloads its file again.

See [Troubleshooting](../troubleshooting.md) for startup errors and worker boot failures.

## Recover from a missing asset

Publish immutable chunks, workers and Wasm before the HTML that references
them. Retain the full set while an old page could still request its first
lazy import. A cached page may still need the code that opens a rooted folder.

`wafflify.wasm` is one of these files. A `fork` downloads it when the program has no usable fork copies. Listen with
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
   `runtime.filesystem.sync()`. Export memory-backed data separately.
   If saving fails, keep the page open with the buffers available.
4. Call `reload()` on explicit request. It coalesces calls and records a
   verified `sessionStorage` guard after preservation. A previous attempt or
   unavailable guard returns `"blocked"`. Keep the guard across reloads.
   The example never replays a command.
