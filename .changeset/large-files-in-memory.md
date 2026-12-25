---
"@waffle-os/runtime": patch
---

The files of a runtime without storage can have 512 MiB together again, as they could before the new kernel. They had 16 MiB. There can also be more than about 4,000 of them now. The page keeps them in shared memory as long as they are few and small. When that runs low, it starts the disk Worker, which keeps them in its own memory and gives it back when files go. `/disk-worker.js` therefore has to be served also by an app that never uses OPFS.
