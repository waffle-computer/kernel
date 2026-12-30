---
"@waffle-os/runtime": patch
---

The Rust kernel now frees deleted files left over from a last close before it reports that a volume is full. A new file, a large write or a deferred file load can use that space immediately.
