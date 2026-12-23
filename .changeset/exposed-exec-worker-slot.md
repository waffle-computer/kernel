---
"@waffle-os/runtime": patch
---

When a program execs while `runtime.processes()` is first called, the exec now waits for the old program's Worker to leave before it starts the new one. The new program used to be killed when that Worker held the slot it needed. A kill or `runtime.dispose()` ends the wait. If the browser cannot stop the old Worker, the exec fails with that error and starts nothing.
