---
"@waffle-os/runtime": patch
---

A program that is falling asleep no longer hangs when the browser refuses to stop one of its Workers. If the Worker that passes its notifications does not stop, the program sleeps and wakes as usual. If its own Worker does not stop, the command fails, as it does for an awake program. A program that wakes on a page with no free Worker slot now asks idle Workers to leave at once, and no longer waits until they expire.
