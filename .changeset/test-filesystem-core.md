---
"@waffle-os/runtime": patch
---

`createTestFilesystem()` uses the kernel of the package in Bun and Node. Each filesystem has its own memory, and all of them share the compiled kernel.
