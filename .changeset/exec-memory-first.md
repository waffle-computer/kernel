---
"@waffle-os/runtime": patch
---

`exec` now gets the new program's memory while the old program can still carry on. When the browser has no memory left, `exec` returns `ENOMEM` and the caller keeps running. Before, the process could end with status 126.
