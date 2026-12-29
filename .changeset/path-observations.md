---
"@waffle-os/runtime": patch
---

The internal path and permission checks now accept just the file operations they use. This lets tests check the same rules against directory entries and program calls. The public API and runtime behavior stay the same.
