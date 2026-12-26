---
"@waffle-os/runtime": patch
---

A program that another Worker sends is no longer lost when it has to wait for memory or for the compiler, or is stopped before it begins, while the stack is nearly full. It waited for ever then, and so did whoever waited for it.
