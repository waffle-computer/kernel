---
"@waffle-os/runtime": patch
---

Start a threaded program in Firefox after idle thread Workers give their memory back. Firefox can report a failed allocation as a plain string, and the launch used to fail instead of trying again.
