#!/usr/bin/env bash
# Format, lint and tests of Wafflify, natively and for wasm32-unknown-unknown. CI and `bin/check` run this.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo fmt --all -- --check
cargo clippy --locked -p wafflify -p wafflify-cli --all-targets -- -D warnings
cargo test --locked -p wafflify -p wafflify-cli
cargo test --locked -p wafflify --no-default-features --lib --test lazy
cargo clippy --locked -p wafflify-wasm --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p wafflify-wasm --features prepare --target wasm32-unknown-unknown -- -D warnings
