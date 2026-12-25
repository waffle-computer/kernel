---
"@waffle-os/runtime": patch
---

`runtime.mounts` mounts file systems in memory, `/proc` and `/dev`, and takes them away again. The options `mounts` and `filesystemBudget` say what a runtime starts with and how much its files in memory may take. `/tmp`, `/run` and `/dev/shm` are file systems of their own now, so what is in them is gone with the runtime, also when the other files are saved. What an older volume has saved in `/tmp` and `/run` is hidden and not deleted. Beside a saved root, all files in memory together can be 2,048, with 4,096 names; `statfs` tells how many still fit. `filesystem.directoryHandle()` holds a directory open for calls that take one by its number. The saved root is a `diskfs` mount without a `workspace`, and no second workspace can be mounted. `mounts.bind()`, `noexec` and detaching a mount in use are not built yet.
