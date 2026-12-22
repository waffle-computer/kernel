---
"@waffle-os/runtime": patch
---

Disposal saves and closes every mounted volume at once instead of one after another. A stuck or very slow disk no longer keeps a file that was just written to another volume from being saved. When several volumes fail to save, `dispose()` names them in mount order.
