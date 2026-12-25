---
"@waffle-os/runtime": patch
---

When `posix_spawn` breaks down right after it has made the child, for example because the caller's stack is full, the child ends with the caller. Before, its process number stayed in use. The same holds when a child that could not start has to be taken back and that breaks down.
