---
"@waffle-os/runtime": patch
---

Keep fatal signals pending while a process is stopped. SIGCONT lets them take effect, and SIGKILL still ends the process immediately.
