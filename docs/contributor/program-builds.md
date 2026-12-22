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

The runner picks its host from the program's imports:

- A program that defines its memory runs on a stock Preview 1 host over `node:wasi`. It may take
  several `--dir` grants, including `/`, plus `--argv0`, `--clock-realtime-ns` and
  `--require-clock-read`. This host needs Node 26. Bun's `node:wasi` does not return the guest's
  exit status, so under Bun the runner refuses these programs with `StockHostUnavailableError`
  and status 126.
- A program that imports its memory (`wasm32-wasip1-threads`, or a shared-memory `wasm32-wasip1`
  build) runs on Waffle's kernel through `createRuntime`, with threads. The kernel takes one Linux
  host directory, so pass exactly one `--dir` below `/`, and that directory must contain
  `PROGRAM.wasm`. Its guest path becomes argv[0]. The stock-only options above are refused.
  This path also runs under Bun (`bun wasi-command.mjs …`).

Both hosts share the rest of the contract:

- Each `--dir` mounts `HOST` read-write at `GUEST`. Mapping a directory to its own path
  (`--dir /src=/src`) keeps absolute host paths valid inside the guest.
- Without `--cwd`, the guest starts in the guest path of the host working directory when a `--dir`
  with an absolute guest path covers it, and at `/` otherwise. Relative arguments then resolve as they would natively.
- The guest sees only the `--env` variables. Standard input, output and error are the runner's own.
- The runner exits with the guest's status: its exit code, `128 + signal` after a fatal signal,
  and 127 or 126 when the program cannot start on its host.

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

## Verify the SDK and live release smoke

From the kernel checkout, run the provisioned SDK tests and the pinned live smoke against published
`waffle-program-release/5` artifacts:

```sh
bun run check:tools
bun run test:tools
bun run test:program-sdk
bun run smoke:programs
```

See [Program releases](../program-release.md) for the `waffle-program-release/5` catalog format and
publication pipeline in `waffle-computer/build-recipes`.
