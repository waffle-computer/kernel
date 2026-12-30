---
"@waffle-os/runtime": patch
---

A rejected Worker memory report no longer increases the page's allowance for shared memory. With the Rust core, a blocking connection waiting for a full listener now reports `ECONNREFUSED` if that listener closes, even when another thread has since set `O_NONBLOCK`.
