---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now frees a deleted file at once when a signal ends the last program that had it open, also when the runtime sends that signal itself. The file stayed in memory until the next call that frees something.
