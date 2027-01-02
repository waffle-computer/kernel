---
"@waffle-os/runtime": patch
---

Threads of the same process can now share one WebAssembly instance in a Worker. This saves memory and startup time for programs with large function tables. Each thread keeps its own stack and thread-local variables.
