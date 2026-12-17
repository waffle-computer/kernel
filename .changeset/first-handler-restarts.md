---
"@waffle-os/runtime": patch
---

A blocking call interrupted by several handled signals now restarts when the first handler that ran has `SA_RESTART`, as on Linux, where only the first signal taken meets the call. Before, every handler had to have it.
