# Configure program loading

Choose the programs your page installs. The collection lists registrations. Executable files can also run directly. Waffle never searches a remote catalog or creates an interpreter to satisfy a missing command.

This example uses the [hello module](run-a-wasi-program.md#compile-a-guest)
in your app's public folder. Choose `onDemand` to install the name now and
fetch the bytes on first use. Choose `preload` to prepare the program before
you enable a control that needs it.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"

const tools = defineProgramPackage({
  name: "tools",
  programs: [{ path: "/usr/bin/hello", wasm: new URL("/hello.wasm", location.href) }],
})
const runtime = createRuntime({ programs: { onDemand: [tools] } })
await runtime.programs.ready
await runtime.programs.preload("hello")
```

`createRuntime()` returns immediately. `programs.ready` waits for the initial
installations and requested preloads. Commands wait for installation and can
run while unrelated preloads continue. Preloading starts no process.
After a failed preload, retry with `preload`. The original `ready` promise
keeps its result.

Set `preload: true` on a [package entry](run-a-wasi-program.md#install-bytes-directly)
to load and compile it in the background. If a command has started, Waffle gives it a
chance to print first. An idle runtime can start loading right away. Neither installation
nor `programs.ready` waits for this background work. The first start retries a failed
load. For a separate installation, pass `onLoad(program, state)` to `installPrograms`
to follow progress.

## Run an executable file

For a file installed directly into the filesystem, pass trusted build receipts
to `createRuntime({ preparedReceipts: [receipt] })`. Waffle hashes the leased
file revision and selects by output SHA-256. Copies and hard links work without
path registration. Unknown bytes go through normal admission. See
[prepared programs](../host-abi.md#prepared-programs).

## Add programs after startup

Await installation before starting a command. Pass a package or a selection such as `tools.pick("hello")` to
`runtime.programs.onDemand()` or `runtime.programs.preload()`. A selection
includes its aliases. Adding the same definition again is safe. A second
definition that claims the same path fails with `ProgramConflictError`.

`preload` also accepts the name or absolute path of an installed program.
An unknown name fails without a download. A script package needs an installed
interpreter. For a Wasm program that needs JavaScript of its own, use a
[program adapter](program-adapters.md).

Preloading starts no process. Waffle launches programs in its own Worker and rejects
a custom `programs.launcher` at startup.

## Stream a prepared program

A browser Worker can compile a packed Wasm program as it arrives from a URL.
Give the program its build receipt in `prepared`. A custom `source(signal)` can
return a `Response` with a body that reports progress, or a `Uint8Array`.

For a program without an adapter or `fork`, the Worker checks the size and SHA-256
before the program can run. The workspace file can stay empty of data until a
command reads it. That read calls the source again, so return the same bytes
each time. Even a read before the first start can trigger two downloads, one to
compile the program and one to fill its file. A program that still needs a rewrite
uses a buffer during preparation.

## Bound URL downloads and cancel loading

A program declared with `wasm: URL` has a default download limit of 256 MiB. Set
`maxDownloadBytes` on that program to a positive safe integer to choose another limit.
Waffle rejects an advertised `Content-Length` above the limit before reading the body.
It also counts actual streamed bytes, including when the header is missing or inaccurate,
and cancels the unread body on overflow or HTTP failure. The limit bounds accepted response
bytes, not peak memory during download, rewriting or compilation. Stream chunks, buffer
growth and the runtime's source snapshot can add memory above that limit. Custom `source()` and
`script.source()` loaders own their resource limits.

The installation owns a URL download's abort signal. Concurrent preload, execution and
aliases share the existing module load. Canceling one execution does not abort a load
another consumer needs. Removing the program, disposing its installation or disposing the
runtime aborts its URL fetch, including while waiting for headers or body bytes. An
`installPrograms` caller can also abort its installation with `options.signal`.

`source(signal)` and `script.source(signal)` get an abort signal too. It is aborted when the
program is removed or the runtime ends, also long after the loader has answered. It is aborted
as well when this load fails, such as when the Worker for the program's adapter can't start. The
next load calls the loader again with another signal. So does a `fork` that needs the program's
bytes when its file was changed or deleted. Nobody waits for the loader once its signal
is aborted. A late answer
or error is dropped. The package's `dispose` can run while such a loader still works, so a loader
that writes files should stop when the signal is aborted, or `dispose` should wait for it.

After an HTTP or network failure, preload or run the program again.
An aborted installation cannot restart a fetch.

## Inspect and remove programs

```ts
const hello = runtime.programs.get("hello");
await hello?.preload();
for (const program of runtime.programs) console.log(program.name, program.mode, program.state);
await hello?.remove();
```

The collection is iterable and has `forEach`. `status()` returns its current handles. A handle's desired `mode` is `onDemand` or `preload`. Its actual `state.kind` is `registered`, `preparing`, `loaded`, `error`, or `removed`. An error state also contains `error`. Switching a loaded program to on-demand mode does not discard its compiled module.

Removal stops new launches and aborts outstanding loads. It waits for
running programs to finish. Await `remove()` before you reuse a path.
The last member of a package releases the resources it prepared.
See [installation and cleanup](install-program-packages.md#uninstall).

## Reopen a workspace

Use one runtime for the terminal and program list. The
[ProgramSession example](../../packages/waffle/examples/program-session.ts)
wraps the collection. Copy it into the app and change its runtime import
to `@waffle-os/runtime`. Use this in place of creating a runtime directly.

Pass your runtime options to `session.open()`. Use `session.preload(name)` to
prepare a program and `await session.close()` to end the session.

Read a new snapshot after commands change the collection. Only a known,
empty catalog means no commands are installed. A failed startup keeps its
original error even when a later preload succeeds.

Opening another workspace invalidates the view immediately. Late results
return `superseded`. The example waits for disposal before starting the
replacement. If disposal rejects, keep the replacement blocked. See
[storage ownership](../storage.md).
