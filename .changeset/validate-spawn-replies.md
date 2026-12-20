---
"@waffle-os/runtime": patch
---

The runtime now rejects inconsistent filesystem replies when starting a child process. If cleanup also fails, the caller receives the original spawn error and the runtime reports the cleanup failure separately.
