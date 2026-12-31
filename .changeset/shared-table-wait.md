---
"@waffle-os/runtime": patch
---

Disk Workers share the page's lock and recovery rules, including how to finish an interrupted update and notify callers when storage fails.
