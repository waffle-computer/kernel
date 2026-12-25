---
"@waffle-os/runtime": patch
---

`dispose()` of a runtime without storage no longer takes a second longer when the browser ends the Worker for large files in that moment. An error of that Worker's start isn't reported any more once the runtime ends.
