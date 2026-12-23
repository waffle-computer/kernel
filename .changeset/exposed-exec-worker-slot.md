---
"@waffle-os/runtime": patch
---

When a program execs while `runtime.processes()` is first called, the exec now waits for the old program's Worker to leave before it starts the new one. The new program used to be killed when that Worker held the slot it needed. A kill or `runtime.dispose()` ends the wait, and an old Worker that the browser cannot stop is reported as an error.
