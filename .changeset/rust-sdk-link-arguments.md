---
"@waffle-os/runtime": patch
---

The Rust SDK's link arguments no longer change the names of a program's crates, so a program that links two versions of a crate has the same bytes when the SDK is in another folder. Crates that the SDK patches still need the SDK below the program's workspace for that. `cargo waffle config` lists the arguments as `linkArgs` instead of `rustflags`.
