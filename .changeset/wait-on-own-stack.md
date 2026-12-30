---
"@waffle-os/runtime": patch
---

A program that another Worker sends is no longer lost when it has to wait for memory or for the compiler, or is stopped before it begins, while the stack of another one is nearly full. It waited for ever then, and so did whoever waited for it. A command that the page starts at such a moment no longer ends with `ENOMEM` although there is memory.
