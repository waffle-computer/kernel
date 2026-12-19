---
"@waffle-os/runtime": patch
---

In a program with threads, an empty terminal read with `VMIN` 0 and `VTIME` 0 no longer asks the kernel to hold the descriptor, because it never waits. A blocking terminal write longer than the room for its output no longer sends its bytes to the process owner twice.
