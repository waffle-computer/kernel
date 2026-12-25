---
"@waffle-os/runtime": patch
---

A packed program imports its memory, which the kernel makes for each instance, so no program that the build has packed is rewritten when it starts. Packed programs have format 3 now: build them again with this version's tools. A test that starts a packed file itself gets the memory from `memoryForProgram(bytes)` in `wasi-command.mjs`.
