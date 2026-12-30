---
"@waffle-os/runtime": patch
---

Disk Workers using the Rust core now start without constructing the TypeScript kernel. They share the page's lock and recovery rules, including how to finish an interrupted update and notify callers when storage fails.
