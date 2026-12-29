---
"@waffle-os/runtime": patch
---

With the Rust core, the page now uses the same open file to check pending contents, read a program image and advance the file position. Reads of cached data still skip the extra file lookup.
