---
"@waffle-os/runtime": patch
---

A page with a declared memory budget no longer refuses a program because finished programs' memory has not been collected yet. Chromium and Firefox can leave that memory uncollected for a long time, so a page that started many threaded programs one after another could fail with `ENOMEM` while nothing used most of its budget. When a start doesn't fit, the runtime now stops counting the memory of programs whose Workers have all provably stopped, oldest first. At most half the budget can be uncounted and still uncollected at once. `runtime.sharedMemory.snapshot()` and the refusal report it as `uncollectedBytes` and `uncollected`.
