---
"@waffle-os/runtime": patch
---

A program starts even if the Worker that has just compiled it ends at that moment, for example because the browser is short of memory. Before, it could wait for good, and so did whoever read its output. If its file is gone or has other content by then, the program ends as if killed.
