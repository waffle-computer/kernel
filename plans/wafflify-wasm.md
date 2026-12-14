# Consecutive Wafflify calls in WebKit

A single pass on the 6,231,466-byte CPython input used 2,319 of 4,096 pages
and produced a valid 15,422,400-byte module. Measure peak memory across consecutive
calls before collection. Trigger a driver trap and determine whether the next call
needs a fresh instance. Keep the TypeScript default described in [ADR 009](../docs/adr/009-rust-for-wasm-tooling.md).
