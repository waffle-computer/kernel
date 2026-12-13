---
"@waffle-os/runtime": patch
---

Wake a threaded program's main image for handled signals while it waits in `pthread_join` or another supervised memory wait. A sibling's process-directed `kill` also wakes the main image in `sigsuspend`.
