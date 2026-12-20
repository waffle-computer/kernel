---
"@waffle-os/runtime": patch
---

Nonblocking reads from inherited pipes and reopened FIFOs now return queued bytes immediately. Once the last writer closes, readers drain those bytes before seeing EOF.

The pipe layout changes from 9 to 10. Use the same runtime build in the host and every bundled Worker. Embedders can remove the pipe relay options and calls to `pumpRelay()` or `startRelay()`. The broker still watches for closure and recovers stopped Workers.
