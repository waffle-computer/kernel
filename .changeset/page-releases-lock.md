---
"@waffle-os/runtime": patch
---

Move the page's existing lock release during Worker shutdown into the Rust core. The page still waits for the Worker to exit before reusing its number.
