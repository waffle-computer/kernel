# Wafflify fork-pass differential

Opt-in check that runs real compiled C programs under Node's Wasm engine twice:

- **plain**: `wafflify process` without the continuation-fork transform (the `wafflify.suspend` import is renamed away so only interrupt instrumentation runs),
- **transformed**: `wafflify process` with the continuation-fork transform enabled.

Both arms must match on exit status, stdout, and stderr across all dash shell cases and all seven CPython regression groups (`test_grammar`, `test_exceptions`, `test_generators`, `test_sys`, `test_int`, `test_string.test_string`, `test_yield_from`). Wholly skipped CPython groups fail.

## Usage

Build the dash fixture once (used by `crates/wafflify/tests/dash_round_trip.rs`):

```sh
node tools/wafflify-differential.ts build /tmp/wafflify-diff dash
node tools/wafflify-differential.ts test /tmp/wafflify-diff dash
```

To build and test both `dash` and the continuation-fork CPython variant (which appends `-D_WAFFLE_CONTINUATION_FORK`, links `waffle-continuation-fork.o` from this checkout's sysroot, and passes `guest.ts` as `--host-runner`), point `WAFFLE_BUILD_RECIPES_DIR` at a `waffle-computer/build-recipes` checkout:

```sh
WAFFLE_BUILD_RECIPES_DIR=/path/to/build-recipes node tools/wafflify-differential.ts build /tmp/wafflify-diff
node tools/wafflify-differential.ts test /tmp/wafflify-diff
```

If you already built an unprepared continuation-fork `python.wasm` (importing `wafflify.suspend`) alongside `python-stdlib.tgz`, pass `WAFFLE_PYTHON_FIXTURE_DIR=/path/to/fixture` instead of `WAFFLE_BUILD_RECIPES_DIR`.
