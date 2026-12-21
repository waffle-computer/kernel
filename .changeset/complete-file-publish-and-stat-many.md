---
"@waffle-os/runtime": patch
---

Add single-savepoint `< 256 KiB` direct DiskFS complete-file publication, `Uint8Array` overloads on `RootedFilesystem.replaceFile` and `replaceContent` (with `CompletePublishOptions`, synchronous option/buffer snapshotting, and zero-copy transferable worker transport), and bounded `RootedFilesystem.statMany` (`MAX_BATCH_STAT_PATHS = 256`) with shared wire-error revival.
