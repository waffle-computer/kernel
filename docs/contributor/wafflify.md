# Inspect and prepare WebAssembly with Wafflify

Use `report` to find which functions can reach a fork. Use `process` on
the final linked bytes to prepare a command for distribution. Keep the
unmodified input so you can rebuild when the tool revision changes.

## Build and run the CLI

From the repository root, build the native driver and put it on `PATH`.
Use a [continuation fork input](../guides/threads-and-fork.md#resume-both-sides-of-fork)
for the transform example.

```sh
cargo build --manifest-path crates/Cargo.toml --locked -p wafflify-cli
export PATH="$PWD/crates/target/debug:$PATH"
wafflify report fork.raw.wasm --json
wafflify transform fork.raw.wasm -o fork.transform.wasm --json
wafflify process fork.raw.wasm -o fork.wasm --json --receipt fork.json
wafflify abi --json
```

| Command     | What to inspect                                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report`    | Admission, the set of callers that can reach `wafflify.suspend` and transform statistics. Use `--leaf` with a function or `module.name` to trace another call. |
| `transform` | The continuation rewrite in isolation. Use the output to inspect generated code.                                                                               |
| `process`   | The fork transform when the intrinsic is present, followed by interrupt instrumentation. Use the original input even if you ran `transform` first.             |
| `abi`       | The continuation ABI revision, export names, modes and record layout used by the runtime.                                                                      |

For a pthread command, add `--profile supervised-thread` to `process` so
Waffle can supervise atomic waits. The default profile is `ordinary`.

When a pthread command imports `wafflify.suspend`, use `process` with
`--receipt`. Wafflify checks the guarded memory initializer and wraps both
`_start` and `wasi_thread_start`. The thread entry
`__wafflify_rewind_thread(arena, tid, start_arg)` takes three i32 arguments
and returns no value. It restores the captured globals and resumes the
saved call without repeating stack or TLS setup.

The loader checks the prepared bytes for the guard address and its complete
value of 2. The launcher still restricts live [continuation fork](../host-abi.md#continuation-fork)
to commands with private memory.

## Where the passes run

[`crates/wafflify`](../../crates/wafflify/src/lib.rs) contains the shared
`no_std` Rust implementation. Admission checks the module and bounds the
analysis. For a continuation build the transform follows calls back from
the suspend import. It rewrites those callers to save live state and emits
rewind copies that restore frames in the child. It replaces the intrinsic
with a generated leaf, wraps `_start` and validates the output. Interrupt
instrumentation inserts checkpoints so that a signal can end whatever a program
computes. Every loop has one, and so does one function on every circle of calls,
found by [`entries.rs`](../../crates/wafflify/src/interrupt/entries.rs). A few
functions that a large tree of calls hangs under have one too. An instruction
that fills or copies memory takes its length off the countdown, and a long one
runs in pieces with a check between them. The pass then reads its own output
again and refuses a program with a loop or a circle that has no check.

[`wafflify-cli`](../../crates/wafflify-cli/src/main.rs) handles native file
I/O and JSON reports. [`wafflify-wasm`](../../crates/wafflify-wasm/src/lib.rs)
runs in a private Wasm instance that owns the input and output buffers. It
has two builds:

- `wafflify.wasm` synthesizes the rewind companion of a prepared program. A
  page loads it the first time a program forks that came
  [without its copies](program-builds.md#make-the-copies-for-fork-in-the-build), or whose files of copies don't load.
- `wafflify-prepare.wasm` also prepares programs and returns either a receipt
  or a diagnostic, and it can write a companion with some of the copies only.
  Build tools and tests load it. Add `--features prepare` to build it.

The companion build leaves out `wafflify`'s `full-checks` feature. Every
operator of the program it reads still goes through `wasmparser`'s own rules, but
[`check.rs`](../../crates/wafflify/src/check.rs) links them for the admitted
proposals only. To admit another proposal, add it to `interrupt::FEATURES` and
to `if_admitted!`; a unit test compares the two.

Each build checks something different:

| What                         | `wafflify.wasm`, in a page          | `wafflify-prepare.wasm` and the CLI           |
| ---------------------------- | ----------------------------------- | --------------------------------------------- |
| The module it reads          | Checked, up to the size limit       | Checked, up to the size limit                 |
| The module it writes         | Not checked                         | Checked against the proposals Wafflify admits |
| The companion before it runs | The browser checks it to compile it | The browser checks it to compile it           |

A bug in Wafflify that produces an invalid companion therefore reaches a page as
a `CompanionRefusedError` that carries the browser's message. A browser also accepts
proposals that Wafflify refuses, so CI looks for those. It builds companions with the
`wafflify.wasm` that pages load and checks each one in two ways:

- `wafflify validate` runs `wasmparser` on the finished companion with only the proposals
  Wafflify admits. It shares no code with the passes, so it also finds a fault that both
  builds have.
- The preparation build has to return the same bytes, and to refuse the same programs.

To run the check:

```sh
mkdir /tmp/inputs
WAFFLIFY_COMPANION_INPUTS=/tmp/inputs cargo test --manifest-path crates/Cargo.toml -p wafflify
bun tools/wafflify-companions.ts tests /tmp/inputs
bun tools/wafflify-companions.ts programs
```

The first command records every program that the crate's tests build a companion for.
The second builds each of them whole, cut short and with changed bytes, and fails when
too few of the whole ones get a companion. The third does the same for the released
Bash and git, as they were before their build packed them.

`node packages/waffle/scripts/build-wafflify.ts` builds both into
`packages/waffle/interrupt`, with one codegen unit for `wafflify.wasm`. To
compile one, use
`cargo build --manifest-path crates/Cargo.toml -p wafflify-wasm --target wasm32-unknown-unknown`.
The native CLI stays out of the runtime package. See [ADR 009](../adr/009-rust-for-wasm-tooling.md).

## Module size and memory

Wafflify reads modules up to 256 MiB, which covers desktop applications of
80 to 150 MB. The [admitted store](../../packages/waffle/interrupt/admitted-store.ts)
keeps entries up to the same size, so a prepared program of that size
launches from the store after a reload. The limit applies to what the tool
is given. The fork transform of a 150 MB module produces more than 256 MiB,
and the rest of the pipeline accepts it.

The WebAssembly driver imports its memory. For each call the host sizes that
memory with `wafflifyMemoryBytes` in
[`wafflify-limits.ts`](../../packages/waffle/memory/wafflify-limits.ts) and
charges it to the page's shared-memory budget until the call returns:

- Interrupt instrumentation takes 16 MiB plus 4.25 bytes per input byte.
  Real programs grown to 50 to 150 MB peaked at 3.3 to 3.7 bytes per
  input byte.
- A module that imports `wafflify.suspend` also runs the fork transform,
  which takes 24 bytes per input byte. At the same sizes it peaked at 21.4
  to 21.9.
- On-demand companion synthesis from a prepared ABI 2 continuation module
  uses `wafflifyCompanionMemoryBytes` (16 MiB plus 16 bytes per prepared
  module byte) charged through the same temporary page-memory ledger.

A page that cannot afford the charge refuses the launch with `ENOMEM`. When
the memory a module needs is above the 4 GiB a wasm32 memory can hold, the
tool fails with `WafflifyMemoryError` before it starts. For the fork transform
that limit falls near 170 MiB of input. A call that fills its memory traps,
and the host reports that trap as the same error. The native CLI has no such
cap. [Reproduce the measurements](../benchmarks/README.md#large-modules).

## Inspect large functions

The [transform thresholds](../../crates/wafflify/src/transform.rs) measure
encoded function bodies, including local declarations and instructions.
They account for instrumentation when running `process`.

- For V8's 500-byte inlining threshold, Wafflify can share one save
  epilogue across capture sites if that form is smaller and fits the limit.
- JavaScriptCore's optimizing tier has a 100,000-byte cutoff. Above 96,000
  bytes Wafflify splits a rewind copy into restore and resume code.
  It also moves runs of large normal and resume bodies into separate
  functions and splits large restore prologues. A body that stays over the cutoff is
  refused. `wasm-opt` can build such a body when it inlines a large function into its only
  caller, and `--one-caller-inline-max-function-size` limits that.

For experiments, use `--compact-captures-up-to`, `--split-copies-above` or
`--outline-above` with byte counts. Inspect `cutoffBreaches` before using
`--allow-over-cutoff` to examine a refused output. Receipt generation
requires the production thresholds, interval, policy and transform settings.

## Ship the receipt with the program

Receipts record `source` and `output` byte counts and SHA-256
digests, the interrupt `profile`, `fork` set to `"continuation"` or `null`,
and `functions` runs mapping output indices to source indices. The receipt
revision and the continuation ABI revision (2) are separate numbers.

A receipt can also have `copies`: the absolute addresses of the files that the build has made for `fork`. The generated
`<name>-prepared.ts` [has them](program-builds.md#make-the-copies-for-fork-in-the-build), and the JSON files have not.

Use `prepared` in a program descriptor or supply trusted `preparedReceipts`
for [filesystem executables](../guides/configure-program-loading.md#run-an-executable-file).
Any change to the output bytes invalidates their match. Run optimizers
before preparation. On a revision mismatch, rebuild from the original
module. The [receipt parser](../../packages/waffle/core/wasi/prepared-receipt.ts)
rejects malformed records and other revisions. See
[prepared programs](../host-abi.md#prepared-programs) for loader checks.
