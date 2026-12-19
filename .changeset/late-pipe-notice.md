---
"@waffle-os/runtime": patch
---

A pipe that a thread makes just before it returns stays usable by the rest of its process, even when the page is too busy to hear of the pipe within 50 milliseconds. Before, another thread's read or write could fail with `ENOTSUP`. The same holds for a pipe made just before another thread calls `exec`.
