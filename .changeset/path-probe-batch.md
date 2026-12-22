---
"@waffle-os/runtime": patch
---

Limit the work of one `runtime_fs.path_probe` call. A list that expands to more than 131,072 names now returns `ELOOP`, where it could occupy the filesystem Worker for seconds. Links count, and so do names looked up again after a lazy path was fetched. Ordinary lists never reach the limit.
