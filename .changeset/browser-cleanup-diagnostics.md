---
"@waffle-os/runtime": patch
---

When browser processes outlive the five-second SIGKILL confirmation window, the test runner now includes their process state and kernel wait channel when available.
