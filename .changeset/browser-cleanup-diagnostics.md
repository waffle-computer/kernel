---
"@waffle-os/runtime": patch
---

The browser test runner now reports which processes are still present after its five-second SIGKILL confirmation window and preserves the original close error as the cause.
