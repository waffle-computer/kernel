---
"@waffle-os/runtime": patch
---

Preview 1 now reports open devfs devices as character devices across duplicates, threads and inherited descriptors. Empty writes to `/dev/full` fail with `ENOSPC`, and seeks on `/dev/null`, `/dev/zero` and `/dev/full` return zero.
