---
"@waffle-os/runtime": patch
---

With the Rust core, file watches retry a busy read in Rust. The page now uses the same core for the lifetime of a watch or terminal, including the final output before hangup.
