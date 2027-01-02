---
"@waffle-os/runtime": patch
---

Programs that can map shared files now reuse a WebAssembly instance across threads in the same Worker. This reduces memory use and thread startup work even when the program never maps a file.
