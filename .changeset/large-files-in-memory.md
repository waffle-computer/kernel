---
"@waffle-os/runtime": patch
---

The files of a runtime without storage can have 512 MiB together again, as in 0.0.212. The page keeps them in shared memory as long as they are few and small. When that runs low, it starts the disk Worker, which keeps them in its own memory and gives it back when files go. An app that never uses OPFS therefore needs the file of the disk Worker too.
