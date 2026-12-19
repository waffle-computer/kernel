---
"@waffle-os/runtime": patch
---

Keep fatal signals pending while a process is stopped. SIGCONT lets them take effect in Linux signal order, and SIGKILL still ends the process immediately. After a terminal hangup, the session leader's exit now resumes the former foreground group.
