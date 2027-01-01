---
"@waffle-os/runtime": patch
---

A page can have 1,024 files open below its folders of `filesystem.root()`, and one more is `EMFILE`. A path has at most 4,095 bytes.
