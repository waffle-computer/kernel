---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `truncate` of a long file always cuts it to the end, also when another program renames or deletes the file meanwhile.
