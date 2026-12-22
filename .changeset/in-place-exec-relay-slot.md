---
"@waffle-os/runtime": patch
---

Keep a program alive when it execs while the browser has no Worker slot free for its new notification relay, and let a program killed during that wait finish.
