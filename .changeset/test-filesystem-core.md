---
"@waffle-os/runtime": patch
---

`createTestFilesystem` uses the packaged Rust kernel in Bun and Node. Each filesystem has its own memory and shares the compiled kernel with other fixtures.
