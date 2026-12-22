---
"@waffle-os/runtime": patch
---

Keep `CLOCK_MONOTONIC` in step across processes, timers and `/proc` when the browser gives a Worker a time origin that disagrees with the others. A Worker paused at the wrong moment could run a millisecond or more behind for its whole life, and changing the computer's clock moved every process started afterwards. Each process now checks its clock against the filesystem kernel before any of its code runs, and timers wait until the process owner has done the same. CPU time of the first processes also counts correctly when the owner's clock was off.
