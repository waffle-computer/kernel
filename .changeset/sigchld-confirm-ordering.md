---
"@waffle-os/runtime": patch
---

Fix a race where `sigpending()` could miss a blocked `SIGCHLD` immediately after `waitid()` reported a child's exit.
