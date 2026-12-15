# Fork-free differential

Run this opt-in check on Linux x64 with Node 26, the [development setup](../../docs/development.md), GNU Make and a native C compiler. Set `WASI_SDK_PATH` to wasi-sdk 34 and `WASM_OPT` to the pinned Binaryen 133 executable.

```sh
bun install --frozen-lockfile
node tools/wafflify-differential.ts build .build/fork-free
time node tools/wafflify-differential.ts test .build/fork-free
```

The build downloads hash-pinned dash 0.5.12 sources, links the continuation fork object and optimizes the guest once. The test prepares both variants with the checkout's native CLI each time. Set `WAFFLIFY_EXECUTABLE` to use a prebuilt CLI.

The dash build also compiles native dash from the same archive for the [Wasmtime round-trip test](../../crates/wafflify/tests/dash/README.md). That test invokes `test DIR dash` to run the dash differential and read the without-pass results as JSON lines on stdout. Each line contains the script, exit status, stdout bytes and stderr bytes. Diagnostics go to stderr.

Both variants trap at the fork gates. The control renames the suspend import so `wafflify process` adds only checkpoints. The other variant keeps the intrinsic and must report transformed functions and call sites.

[The rows](rows.ts) use dash builtins. Each row starts fresh instances and compares stdout and stderr as bytes, the exit status as a number, and expected results.
