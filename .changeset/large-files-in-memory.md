---
"@waffle-os/runtime": patch
---

The files of a runtime without storage can have 512 MiB together again, as they could before the new kernel. They had 16 MiB. The page keeps them in shared memory as long as they are small. When that runs low, it starts the disk Worker, which keeps the rest in its own memory and takes no more than the files need. `/disk-worker.js` therefore has to be served also by an app that never uses OPFS.
