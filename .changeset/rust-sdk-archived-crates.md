---
"@waffle-os/runtime": patch
---

With `--offline`, the Rust SDK takes its own crates from the source that Cargo's config names instead of crates.io. A program can now be built without a network from archived crates and an empty `CARGO_HOME`.
