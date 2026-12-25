---
"@waffle-os/runtime": patch
---

`PreviewRouter.bindHost` refuses the origin of the page that owns the runtime. A preview there could read and delete everything that the page has stored.
