#!/usr/bin/env bash
# Format, lint and tests of the relay server. CI and `bin/check` run this.
set -euo pipefail
cd "$(dirname "$0")"
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
