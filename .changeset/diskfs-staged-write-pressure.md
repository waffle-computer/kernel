---
"@waffle-os/runtime": patch
---

Wire visible DiskFS staged publications into write-pressure scheduling and barrier overlap below 8 MiB, validate visible savepoint acceptance synchronously before commit, reclaim discarded stage data and metadata pages in memory without cleanup saves, and release aborted stage handles deterministically on cleanup failure.
