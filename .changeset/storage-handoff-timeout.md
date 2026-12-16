---
"@waffle-os/runtime": patch
---

Report OPFS `NoModificationAllowedError` contention that outlasts the handoff window under a held workspace lock as `VfsError` code `STORAGE_HANDOFF_TIMEOUT`, with a `detail` carrying the browser's error name, message and OPFS file, instead of `WORKSPACE_BUSY`. `WORKSPACE_BUSY` now means only that the kernel mount was refused the workspace Web Lock. A final `InvalidStateError`, catalog-file contention and contention on an extent opened after its window fail `EIO` naming the file and the browser's error, and a kernel-internal `EBUSY` stays an errno.
