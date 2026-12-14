# Build programs for Waffle

Use the upstream program recipe for compiler inputs. This page covers the steps between compiler output and
[release](../program-release.md). For a local build, use the family directories
present in this checkout. The [catalog](../programs.md) distinguishes Wasm
programs, scripts and host commands.

From the repository root, list the selected packages in dependency order.

```sh
bun scripts/program-release.ts --list --families base,git-wasi,python
```

Run `bun run --cwd packages/<family> prepare:package` for each selected
family with the inputs its recipe requires. Base combines coreutils,
findutils, grep, ripgrep and sed. It contributes no guest bytes of its own.
The `git-wasi` route builds C sources, while `git` produces JavaScript bundles.
Python staging takes `--receipt-sha256 HEX QUALIFIED_ARTIFACT` and verifies
the interpreter and archived library together.

## Optimize a private copy

Program release routes use size-focused compiler profiles and pinned Binaryen 133.
Rust uses `opt-level="z"`, fat LTO, aborting panics and one codegen unit. Sed owns
an independent profile. Ripgrep receives the same settings in its upstream
workspace. Python's host C compilation and link use `-Oz -flto`; the native build
interpreter is unchanged. Changing compiler policy requires a new producer build,
not relabeling an accepted archive.

## Staging order

1. Preserve the named compiler output and its locale or producer proof.
2. Optimize a private snapshot with the pinned binary, explicit supported
   features, and `-Oz`. Keep scanner and syscall-wrapper bodies available for
   verification. Preserve imports, exports, memory limits and dynamic metadata.
3. Run the existing patched-libc or direct-Rust filesystem verifier against the
   actual optimized code and function indices. Import names alone are not proof.
4. Strip names from the verified candidate. When the build requests preparation,
   run Wafflify on the stripped bytes. Hash the final bytes and stage the
   program plus its `<name>-program.json` derivation.
5. Compress and pack only the finalized bytes. Pack admission checks the receipt
   chain and reads required files back from the actual archive.

The optimizer strips DWARF but emits names until verification completes. It does
not use fast-math, a closed-world assumption or disabled validation. Relocatable
objects are rejected rather than carrying stale relocation offsets into changed
code. Do not optimize dynamic payload modules without their own qualification.
The `git` script bundle is already minified. Base has no binary of its own.

## Tool and receipts

CI provisions Binaryen with `.github/actions/program-optimizer`. Local builders
set `WASM_OPT` to an explicitly installed Binaryen 133 Linux x64 executable. The
helper checks the exact version and executable SHA-256 on every invocation. See
`tools/program-optimize.ts` and the action for the pinned archive, digest and
complete flags. Family builds never download an optimizer.

Derivations bind the input, named optimized output, stripped bytes and any prepared output
by size and SHA-256. They record the optimizer policy, executable identity,
features, flags, environment and actual transformation source hashes. A Git commit
is provenance, not a reason to invalidate identical transformation sources after
a documentation-only commit.

## Prepare a program for distribution

The published tools use the Wasm build of Wafflify. Load it once in a Bun or
Node build script. Staging still needs the pinned Linux optimizer described above.

```ts
import { loadWafflifyPreparation, stageProgram } from "@waffle-os/runtime/tooling"

const prepare = await loadWafflifyPreparation()
stageProgram("build/app.wasm", "dist/app.wasm", {}, undefined, { prepare })
```

Import `prepared` from `dist/app-prepared.ts` in the package index and set it on
the `PackageProgram` that points to `dist/app.wasm`. Publish both files. Keep
`app-program.json` for verification. To check a staged program, pass the same
step as the fifth argument to `validateProgramDerivation` from the tooling entry.

The native CLI and Wasm build write the same receipt. Both select the interrupt
profile by inspecting the stripped bytes. Rebuild from the original compiler
output when the transform revision changes. Already prepared bytes cannot be
prepared again.

## Optional symbol sidecars

A program can opt in with `stageProgram(..., { emitSymbols: true })`. Staging then
reads subsection 1 of the named optimized candidate before deleting it, and
publishes `<name>-symbols.json` and a generated `<name>-symbols.ts` beside the
program. Symbols refer to the stripped bytes before preparation. The derivation
gains one `symbols` block binding the
sidecar to the optimizer's named output and to the extractor source.

The sidecar is compact JSON with the keys `version` (1), `source` (size and
SHA-256 of the stripped program), `named` (the named candidate), `importedFunctions`
and `names`. `names` has one entry per original function definition, in
definition order. For prepared bytes the runtime uses the receipt's function
map to find each definition. An entry is the producer's name, duplicates
included, or `null` when the producer named none. Imports carry no entry.

The reference module exports `symbols = { url, bytes, sha256 }`. Callers take the
trusted digest from it, never from the fetched sidecar. Packages expose it on its
own subpath (Coreutils: `@waffle-os/coreutils/symbols/echo`), so default imports
never reach it. Package admission requires a declared sidecar and reference to be
listed and to match the derivation, checks any compressed sidecar copies, and
refuses any sidecar a derivation does not declare.

Python retains `python-build.json` verbatim. Its separate `python-program.json`
binds that original receipt and interpreter identity to both transformation steps
and the final interpreter. Payloads, notices and licenses keep their original
identities. This does not qualify new Python compiler flags against an old
producer.

## English program catalogs

Waffle's uutils-based program producer embeds the selected utility's English Fluent
catalog, the common English help catalog, and the common English error catalog.
It does not embed other utilities' catalogs or French catalogs. Unsupported language
requests use uucore's existing English fallback. Unicode collation, normalization,
timezone records, and program argument handling are unchanged.

`tools/program-locales/sources.json` pins the admitted uucore sources,
build scripts and English catalog hashes. The compiler wrapper changes
catalog discovery only for those inputs. It leaves Cargo caches untouched
and rejects unknown sources. Keep `selection.json` and `generated.json`
with the producer evidence. Check regenerated keys, English help, errors,
output bytes and exit status against the same sources and toolchain.

```sh
bun test tools/program-locales/*.test.ts
```

## Check the archive

The shared `tools/program-package.ts` checks `package-artifacts.json` before packing.
Every declared guest, bundle and notice must exist and contain bytes. Python admission verifies
`python-stdlib.tgz` against the producer receipt and regenerates `python-stdlib.ts`
for byte comparison. Both admission and tarball readback reject loose library files. Base admission checks all five family
closures. Packing consumes prepared output and never builds or fetches it. The shared
pack command also reads each required asset back from the actual tarball and rejects
files dropped by an ignore rule or the package's `files` list.

Every WASI guest links wasi-libc. An archive that contains any `.wasm` file, listed in
`package-artifacts.json` or not, must carry the pinned wasi-libc license texts in
`tools/licenses/wasi-libc/` verbatim in a packed notice file, and the pack command refuses it
otherwise. Families append `wasiLibcNotices()` from
`tools/program-notices.ts` to their notices. Python stages it as `assets/wasi-libc.NOTICES.txt`
beside the producer's own notices.

## Verify the actual runtime and packed consumer

After preparing the families once and running `bun run prepare:package` for the runtime:

```sh
bun run programs:check
bun run programs:integration
bun run programs:packed
bun run programs:browser
```

These commands reuse the produced guests. Integration checks the public base/family
exports on one caller-owned runtime. It checks lazy loading, alias sharing,
every family, descriptor forwarding, closed stdout and interruption. The browser
command bundles only the runtime's existing generic workers
and owns its loopback server, headless browser and bundle cleanup.

The packed command installs the actual tarballs in a disposable consumer outside the
workspace. It uses task-local file dependencies and overrides for all seven packages,
then verifies module and guest paths stay inside that installation before running the
same acceptance cases. It removes the consumer after the runtime stops. The consumer goes under the system
temporary directory; set `PROGRAM_CONSUMER_SCRATCH` to put it elsewhere.

The packed Coreutils browser profile verifies one
binary pipeline, explicit disk checkpointing through the browser, and repeated
Worker retirement using only the installed Coreutils and runtime archives.

Local overrides verify the packed files. [Release qualification](../program-release.md)
also checks published dependency names and URLs.
