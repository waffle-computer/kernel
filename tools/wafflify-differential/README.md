# Wafflify fork-pass differential

Opt-in check that runs real compiled C programs under Node's Wasm engine twice:

- **plain**: `wafflify process` without the continuation-fork transform (the `waffle_fork.suspend` import is renamed away so only interrupt instrumentation runs),
- **transformed**: `wafflify process` with the continuation-fork transform enabled.

Both arms must match on exit status, stdout, and stderr across all dash shell cases and all seven CPython regression groups (`test_grammar`, `test_exceptions`, `test_generators`, `test_sys`, `test_int`, `test_string.test_string`, `test_yield_from`). Wholly skipped CPython groups fail.

## Usage

Build the dash fixture once (used by `crates/wafflify/tests/dash_round_trip.rs`):

```sh
node tools/wafflify-differential.ts build /tmp/wafflify-diff dash
node tools/wafflify-differential.ts test /tmp/wafflify-diff dash
```

To include the CPython differential, stage an externally built unprepared `python.wasm` and `python-stdlib.tgz` from `waffle-computer/build-recipes/packages/python` and point `WAFFLE_PYTHON_FIXTURE_DIR` at that directory:

```sh
WAFFLE_PYTHON_FIXTURE_DIR=/path/to/unprepared-python node tools/wafflify-differential.ts build /tmp/wafflify-diff
node tools/wafflify-differential.ts test /tmp/wafflify-diff
```
