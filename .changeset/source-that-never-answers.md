---
"@waffle-os/runtime": patch
---

End a runtime, and remove a program, also when the program's `source` function never answers. The function now gets an `AbortSignal`, which is aborted at that moment, and what it answers later is dropped.
