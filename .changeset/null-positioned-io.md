---
"@waffle-os/runtime": patch
---

On `/dev/null`, `pread` now returns zero bytes and `pwrite` reports the number of bytes discarded, including zero for an empty write. Both calls used to fail with `ESPIPE`.
