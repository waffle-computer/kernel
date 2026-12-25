---
"@waffle-os/runtime": patch
---

Each program with threads that the page brings from outside is compiled once for all Workers. Before, only the first such program was, and every Worker with a thread of a later one compiled that again.
