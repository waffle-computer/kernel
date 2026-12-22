---
"@waffle-os/runtime": patch
---

Limit the work of one `runtime_fs.path_probe` call. A list whose links expand to more than 131,072 names now returns `ELOOP`, where it could occupy the filesystem Worker for seconds. Lists without links, and ordinary ones with them, never reach the limit.
