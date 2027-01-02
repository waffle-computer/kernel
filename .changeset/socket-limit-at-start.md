---
"@waffle-os/runtime": patch
---

A stream send or `MSG_WAITALL` receive now keeps the timeout it started with. If another thread changes the timeout after the first byte moves, the change applies to the next call.
