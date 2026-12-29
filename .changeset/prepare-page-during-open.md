---
"@waffle-os/runtime": patch
---

A page using the Rust core now prepares its WebAssembly instance while the disk Worker opens a saved volume. A page with files in memory still prepares the instance during program downloads.
