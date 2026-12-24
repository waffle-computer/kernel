---
"@waffle-os/runtime": patch
---

`createRuntime()` on the new kernel reads its options for the start, the saved volume and the Workers. A second page on the same volume is told `WORKSPACE_BUSY`, or waits if it asked to. A hidden page that the browser may stop lends its volume to others, and `onOwnershipLost` says when it lost it. A start fails with `StorageUnavailableError` when the browser denies storage or locks, and with `EIO` or `ENOSPC` when the disk fails. `dispose()` gives up a disk that hangs after `shutdownTimeoutMs`, and leaves no Worker, timer or shared memory behind.
