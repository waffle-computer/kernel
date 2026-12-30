---
"@waffle-os/runtime": patch
---

A program that imports a table or global with a typed reference is no longer refused or given a wrong memory size. Waffle now reads past the whole type to the memory import behind it.
