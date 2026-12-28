---
"@waffle-os/runtime": patch
---

With the Rust core, the disk Worker skips inspecting program imports at startup and creates fewer temporary objects when loading a saved directory.
