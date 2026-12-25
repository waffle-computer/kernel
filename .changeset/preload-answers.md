---
"@waffle-os/runtime": patch
---

A preload of a script fails when its interpreter is missing, where it said that the script was loaded. An app can tell the reasons of a failed preload apart again: `code` is `ENOENT` for a missing interpreter and `ENOEXEC` for bytes that are no program, and a load that a removal cuts off rejects with an `AbortError`.
