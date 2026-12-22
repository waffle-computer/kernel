---
"@waffle-os/runtime": patch
---

Keep a program alive when it execs while `runtime.processes()` is first called and the browser has no Worker slot to spare. The exec now waits for the old program's Worker to leave before it starts the new one.
