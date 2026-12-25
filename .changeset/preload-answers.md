---
"@waffle-os/runtime": patch
---

A preload of a script fails when its interpreter is missing, where it said that the script was loaded. The error has the `code` `ENOENT`. A load that a removal cuts off rejects with an `AbortError`.
