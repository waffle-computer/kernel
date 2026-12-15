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
   features, and `-Oz`. Keep scanner and syscall-wrapper bodies available for verification. Preserve
   imports, exports, memory limits and dynamic metadata.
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

Derivations bind the input, named optimized output, stripped bytes and any prepared output by size
and SHA-256. They record the optimizer policy, executable identity, features, flags, environment and
actual transformation source hashes.

## Prepare a program for distribution

The published `@waffle-os/runtime/tooling` entry exposes the Wasm build of Wafflify alongside the
staging and verification helpers. Load Wafflify once in a Bun or Node build script. Staging still
needs the pinned Linux optimizer described above.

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
`waffle-program-release/4` artifacts:

```sh
bun run check:tools
bun run test:tools
bun run test:program-sdk
bun run smoke:programs
```

See [Program releases](../program-release.md) for the `waffle-program-release/4` catalog format and
publication pipeline in `waffle-computer/build-recipes`.
