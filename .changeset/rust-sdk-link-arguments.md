---
"@waffle-os/runtime": patch
---

A program built with the Rust SDK no longer depends on the folder the SDK is in when it links two versions of a crate. `cargo waffle config` lists the SDK's link arguments as `linkArgs` instead of `rustflags`.
