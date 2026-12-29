---
"@waffle-os/runtime": patch
---

A page now holds 8,192 files and 16,384 rows for names in memory at once. This lets programs list large packages and copy files between large directories that used to fail with `ENOMEM` or `ENOSPC`. The extra rows use about 1 MiB of shared memory per page.
