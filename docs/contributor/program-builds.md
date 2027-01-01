# Build programs for Waffle

This page covers the kernel-owned staging, optimization, Wafflify preparation, and symbol sidecar
contract exported from `@waffle-os/runtime/tooling`. Upstream Unix program recipes (`coreutils`,
`findutils`, `grep`, `ripgrep`, `sed`, `awk`, `diffutils`, `jq`, `tar`, `git-wasi`, and `python`)
and [program release](../program-release.md) qualification live in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes). The
[catalog](../programs.md) lists the Wasm program families and their dependency licenses.

## Optimize a private copy

Program builds use size-focused compiler profiles and pinned Binaryen 133 (`WASM_OPT`).
Changing compiler policy requires a new producer build, not relabeling an accepted archive.

## Staging order

1. Preserve the named compiler output and any producer proof.
2. Optimize a private snapshot with the pinned Binaryen 133 `wasm-opt` binary, explicit supported
   features, and `-Oz` unless [the build asks for `-O3`](#tool-and-receipts). Keep scanner and syscall-wrapper bodies available for verification. Preserve
   imports, exports, memory limits and dynamic metadata. A function of more than 10,000 IR nodes,
   about 25 KB, stays out of its only caller, so that merged bodies do not outgrow Safari's
   optimizing tier once Wafflify adds its checks.
   A table or memory without a maximum gets one in the snapshot, as wasm-ld writes them: the table its
   minimum, so that it never reaches the numbers that stand for `SIG_IGN` and `SIG_ERR`, and the memory
   `privateMaximumPages` or 256 MiB. A maximum that is there stays. A program with a `table.grow` for a
   table without a maximum is refused: declare one when you build it. A function import that the linker
   lists twice with one type may become one. Types are compared for function imports only. The
   derivation's `input` is the compiler output before that.
3. Run the patched-libc or direct-Rust filesystem verifier against the actual optimized code and
   function indices. Import names alone are not proof.
4. Strip names from the verified candidate. When the build requests preparation, run Wafflify on the
   stripped bytes. Hash the final bytes and stage the program plus its `<name>-program.json`
   derivation.
5. Publish only the finalized bytes and verified receipts.

The optimizer strips DWARF but emits names until verification completes. It does not use fast-math,
a closed-world assumption or disabled validation. Relocatable objects are rejected rather than
carrying stale relocation offsets into changed code. Do not optimize dynamic payload modules without
their own qualification.

## Tool and receipts

CI provisions Binaryen with `.github/actions/program-optimizer`. Local builders set `WASM_OPT` to an
explicitly installed Binaryen 133 Linux x64 executable. The helper checks the exact version and
executable SHA-256 on every invocation. See `tools/program-optimize.ts` and the action for the
pinned archive, digest and complete flags. Builds never download an optimizer implicitly.

`wasm-opt` runs at `-Oz` for every program. A program that spends its time in its own code can ask
for `-O3`, the only other level:

```ts
import { ProgramOptimizationLevel, stageProgram } from "@waffle-os/runtime/tooling"

stageProgram("build/app.wasm", "dist/app.wasm", {}, undefined, {
  optimizationLevel: ProgramOptimizationLevel.Speed,
})
```

The derivation records the level among the optimizer's flags, and `validateProgramDerivation` accepts
only those two. Measure the program in all three browser engines first: `-O3` can make it larger and
some work slower.

`wasm-opt` also inlines a function into its only caller when the function has at most 10,000 nodes.
A caller of many such functions can become too large, and then
[Wafflify refuses it](wafflify.md#inspect-large-functions) and names it. Give the program a lower
limit in the same options:

```ts
stageProgram("build/app.wasm", "dist/app.wasm", {}, undefined, {
  oneCallerInlineMaxNodes: 1_500,
})
```

The limit is an integer from 0 to 10,000. It is one of the flags in the derivation, so a cached or
rebuilt program with another limit doesn't match. Take the highest limit that leaves room for the
program to grow, because a low one makes programs a little larger.

Derivations bind the input, named optimized output, stripped bytes and any prepared output by size
and SHA-256. They record the optimizer policy, executable identity, features, flags, environment and
actual transformation source hashes.

## Run a command on the build host

Some build steps run target code, such as a configure check or a code generator that must see
wasm32 type sizes. They use the command runner that `wasiCommandPath()` returns
(`tooling/program/wasi-command.mjs` in the installed package). Run it with Node 26:

```sh
waffle="$PWD/node_modules/@waffle-os/runtime"
node "$waffle/tooling/program/wasi-command.mjs" [--dir GUEST=HOST]... [--cwd GUEST] \
  [--env NAME=VALUE]... -- PROGRAM.wasm [ARG]...
```

The runner picks its host by the program's memory:

- A program with a memory of its own runs on a stock Preview 1 host over `node:wasi`. It defines that
  memory, or it is packed and gets one from the runner. It may take several `--dir` grants, including
  `/`, plus `--argv0`, `--clock-realtime-ns` and `--require-clock-read`. This host needs Node 26.
  Bun's `node:wasi` does not return the guest's exit status, so under Bun the runner refuses these
  programs with `StockHostUnavailableError` and status 126.
- A program that imports a shared memory (`wasm32-wasip1-threads`, or a shared-memory `wasm32-wasip1`
  build) runs on Waffle's kernel through `createRuntime`, with threads. The kernel takes one Linux
  host directory. Pass exactly one `--dir` with an absolute guest path below `/`. The runner
  creates the guest mount point. The executable must be inside the host directory and have
  execute permission. Its guest path becomes argv[0]. The stock-only options above are refused.
  This path also runs under Bun (`bun wasi-command.mjs …`).

It refuses a program that isn't packed and imports a memory that nobody shares, as the kernel does.

Both hosts share the rest of the contract:

- Each `--dir` mounts `HOST` read-write at `GUEST`. Mapping a directory to its own path
  (`--dir /src=/src`) keeps absolute host paths valid inside the guest.
- Without `--cwd`, the guest starts in the guest path of the host working directory when a `--dir`
  with an absolute guest path covers it, and at `/` otherwise. Relative arguments then resolve as they would natively.
- Links lead to a path of the guest, so an absolute link starts at the guest's `/`, and `..` behind a
  link is the directory above the one that the link leads to. Only a path that a program gives
  relative to an open directory cannot leave that directory with `..` on the stock host. Node also
  lets no program make a link whose text is an absolute path, or some that begin with `..`.
- The guest sees only the `--env` variables. Standard input, output and error are the runner's own.
- The runner returns the guest's exit code or `128 + signal` after a fatal signal.

After the runner reads the executable and selects the kernel, a missing guest path returns 127.
A kernel startup failure or refused execution returns 126. If a reader closes an output pipe
early, the runner stops the command and returns 141, the shell status for SIGPIPE. Other
output errors and failures reading host input return 1.

Put generated files inside the granted directory. The kernel runner leaves out the usual
writable mount at `/run`. It keeps `/dev/shm` for shared memory and named semaphores.
Files on that temporary volume disappear when the command ends.

The runner leaves the caller's input untouched until a command reads stdin or checks it for
readable data. Three details differ from the private runner.

- Standard input travels through a pipe. A command cannot seek on stdin, even when
  the caller redirects a file into it.
- The runner drains stdout and stderr separately. With `2>&1`, each stream keeps its own order,
  but their writes can interleave differently.
- New files use the guest's umask instead of the caller's umask.

CMake runs a cross-compiled generator through the runner when the runner is the emulator. End the
list with `--`, so arguments that start with a dash reach the guest:

```sh
cmake -S . -B build -DCMAKE_TOOLCHAIN_FILE="$waffle/cmake/waffle-toolchain.cmake" \
  -DWAFFLE_TARGET=wasm32-wasip1-threads ... \
  "-DCMAKE_CROSSCOMPILING_EMULATOR=node;$waffle/tooling/program/wasi-command.mjs;--dir;$root=$root;--"
```

Pick `$root` to hold both the source and build trees. CMake adds the emulator only to a `COMMAND`
that names an executable target. A command that names `$<TARGET_FILE:tool>` must put
`${CMAKE_CROSSCOMPILING_EMULATOR}` in front of it.

## Prepare a program for distribution

The published `@waffle-os/runtime/tooling` entry exposes the Wasm build of Wafflify that prepares
programs, alongside the staging and verification helpers. Load Wafflify once in a Bun or Node build
script. Staging still needs the pinned Linux optimizer described above.

```ts
import { loadWafflifyPreparation, stageProgram } from "@waffle-os/runtime/tooling"

const prepare = await loadWafflifyPreparation()
stageProgram("build/app.wasm", "dist/app.wasm", {}, undefined, { prepare })
```

Import `prepared` from `dist/app-prepared.ts` and attach it to the `PackageProgram` pointing to
`dist/app.wasm`. Keep `app-program.json` for verification. To check a staged program, pass the same
step as the fifth argument to `validateProgramDerivation` from `@waffle-os/runtime/tooling`.

The native CLI (`wafflify`) and Wasm build write the same receipt. Both select the interrupt profile
by inspecting the stripped bytes. Rebuild from the original compiler output when the transform
revision changes. Already prepared bytes cannot be prepared again.

### Make the copies for fork in the build

A forked process goes on in the middle of the parent's functions. It needs a changed copy of each function that is on the
stack. `loadProgramPacking()` makes these copies when you build the program, so that the page doesn't have to at its first
`fork`. Give the packed preparation to `stageProgram` in place of the plain one:

```ts
import {
  loadProgramPacking,
  loadWafflifyPreparation,
  stageProgram,
} from "@waffle-os/runtime/tooling"

const packing = await loadProgramPacking()
const prepare = packing(await loadWafflifyPreparation(), {
  id: "app",
  usualForks: ["main", "run_command"],
})
stageProgram("build/app.wasm", "dist/app.wasm", { forkProfile: "continuation" }, undefined, {
  prepare,
})
```

`usualForks` names the functions that are on the stack when the program usually forks. Their copies go to
`app.fork.wasm`, and all others to `app.fork-rest.wasm`, which a page asks for only when a fork needs one of them. Without
the list there is one file with all copies. Copies of up to 128 KiB are inside `app.wasm` and need no file. A function
that the list lacks costs a second request, never a wrong child. Names that no function has are in `packed.unknownForks`
of the last operation in `app-program.json`.

A page finds the files through the receipt. `prepared` in `app-prepared.ts` has their addresses in `copies`, written as
`new URL("./app.fork.wasm", import.meta.url).href`, so a bundler publishes the files with the program. `app-program.json`
has no addresses. If you make your own catalog from it, add `copies` to each receipt: absolute addresses, the usual file
first. The programs of `programs/manifest.json` name their files in their rows, relative to the manifest:

```json
{
  "id": "bash",
  "path": "/usr/bin/bash",
  "aliases": [],
  "copies": ["bash.fork.wasm", "bash.fork-rest.wasm"]
}
```

The program has the size and the SHA-256 of each of its files. A page runs no file with any other content, and stops
reading one that is longer. A new list also changes the program, so publish the files of one build together. The page adds
the hash to the address: `app.fork.wasm?sha256=<hash>`. A server may ignore the query, and a service worker that keeps the
files for offline use has to. If a file is missing or has another content, the page asks once more, past the browser's
cache.

Two packages can have the same program, each with files of its own. The page then takes them from the package that it
loaded first.

If that answer is wrong too, the page makes all copies of the program itself, and
[`onError`](../runtime-startup.md#files-that-fail-to-load-later) gets a `RuntimeFileError` that names the file. The page also
makes them, without an error, when the receipt or the row has no `copies`. It then downloads `wafflify.wasm`, and the
program's first `fork` takes longer: for Bash 0.15 to 0.2 seconds more on a desktop computer. `fork` fails only when that
does not work either.

In Node and Bun it is the same with files of the computer: `import.meta.url` makes `file:` addresses there, and
`wafflify.wasm` comes from the installed package.

### Build programs for one version of the runtime

A packed program says which format it has and which revision of Wafflify made it. A runtime runs only its own format and
revision, and refuses others with "was prepared for another version of this runtime". Loading a program of a package fails
with that message. For a program of `/programs/` or one that only `preparedReceipts` names, `onError` gets it, and the
program does not start (`ENOEXEC`). Build the program again with the tools of the runtime that you use.

Somebody can have a copy of an older build in a saved workspace. It can run only if its format and revision are those of
the runtime, and the runtime recognizes its bytes. Otherwise it fails with `ENOEXEC`, and `onError` hears that it has to
be installed again. A site remembers programs that a page vouched for, but it can forget them. So [keep supplying
receipts](../guides/install-program-packages.md#install-into-a-runtime) for programs that people need on later visits. A
copy that imports a [refused process call](../reference/compatibility.md#programs-with-a-refused-process-call) fails with
`ENOEXEC` too, and the console names the call.

The end of a file shows both numbers, `version` and `tool`:

```sh
tail -c 600 dist/app.wasm | strings
```

A packed program doesn't define its memory. It imports it as `env.memory`, with the size and the maximum that the program
had before, and the kernel makes one for each instance. `runWasiCommand` in the package's `wasi-command.mjs` does the same.
If a test makes an instance of a packed file itself, it can get the memory from there:

```js
const memory = memoryForProgram(bytes)
const instance = new WebAssembly.Instance(module, {
  ...imports,
  ...(memory && { env: { memory } }),
})
```

The memory is `undefined` for a program that isn't packed and for one with threads.

For a new list, stage the program with `WAFFLE_NAMED_PROGRAMS_DIR` set. Then run this in `packages/waffle`, which starts
ordinary commands in a shell or in `git` and prints the names as JSON:

```sh
bun tests/kernel/runner/fork-functions.ts dist/bash.wasm named/bash-named.wasm
```

## Optional symbol sidecars

A program can opt in with `stageProgram(..., { emitSymbols: true })`. Staging then reads
subsection 1 of the named optimized candidate before deleting it, and publishes `<name>-symbols.json`
and a generated `<name>-symbols.ts` beside the program. Symbols refer to the stripped bytes before
preparation. The derivation gains one `symbols` block binding the sidecar to the optimizer's named
output and to the extractor source.

The sidecar is compact JSON with the keys `version` (1), `source` (size and SHA-256 of the stripped
program), `named` (the named candidate), `importedFunctions` and `names`. `names` has one entry per
original function definition, in definition order. For prepared bytes the runtime uses the receipt's
function map to find each definition. An entry is the producer's name, duplicates included, or `null`
when the producer named none. Imports carry no entry.

The reference module exports `symbols = { url, bytes, sha256 }`. Callers take the trusted digest
from it, never from the fetched sidecar.

## Verify the SDK

From the kernel checkout, run the provisioned SDK tests:

```sh
bun run check:tools
bun run test:tools
bun run test:program-sdk
```

See [Program releases](../program-release.md) for the `waffle-program-release/6` catalog format and
publication pipeline in `waffle-computer/build-recipes`.
