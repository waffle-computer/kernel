#!/usr/bin/env bash
# Format and lint of the kernel's core. CI and `bin/check` run this.
set -euo pipefail
cd "$(dirname "$0")"
cargo fmt --all -- --check
cargo clippy --locked --workspace -- -D warnings
# The tool that puts pauses into the tests' modules. From the repository's root, because the settings beside the core's
# crates are for WebAssembly.
cd ../..
cargo fmt --manifest-path crates/kernel/pauses/Cargo.toml -- --check
cargo clippy --locked --manifest-path crates/kernel/pauses/Cargo.toml -- -D warnings
# The module that programs exchange shared memory with.
cargo fmt --manifest-path crates/kernel/exchange/Cargo.toml -- --check
cargo clippy --locked --manifest-path crates/kernel/exchange/Cargo.toml --all-targets -- -D warnings
