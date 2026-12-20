---
"@waffle-os/runtime": patch
---

Keep `/proc/<pid>/stat` and `/proc/stat` CPU accounting monotonic across `SIGKILL`, lane detach, and process exit settlement by moving per-image live CPU slots into `ProcessDirectory` with owner-only per-row seqlock folding.
