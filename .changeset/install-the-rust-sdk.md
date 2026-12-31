---
"@waffle-os/runtime": patch
---

`installRustSdk()` in `@waffle-os/runtime/tooling` installs the Rust SDK from this package, without a checkout of the kernel. It puts `cargo waffle` and everything it needs into a folder of yours. Nothing happens until you call it, and it never writes to the installed package.
