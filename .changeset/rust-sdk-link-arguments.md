---
"@waffle-os/runtime": patch
---

The Rust SDK's link arguments no longer change the names of a program's crates, so a program that links two versions of a crate has the same bytes when the SDK is in another folder. With crates that the SDK patches, the SDK also has to be at the same place inside the program's workspace. `cargo waffle config` lists the arguments as `linkArgs` instead of `rustflags`.
