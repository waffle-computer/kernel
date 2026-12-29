---
"@waffle-os/runtime": patch
---

When startup skips an incomplete save and cannot read part of the previous save, Waffle now warns the page that changes may be missing. The warning gives the time before the affected save.
