---
"@waffle-os/runtime": patch
---

Disposal saves and closes every volume at once instead of one after another, including one unmounted with `{ detach: true }` that something still holds open. A stuck or very slow disk no longer keeps a file that was just written to another volume from being saved. When several volumes fail to save, `dispose()` names those still mounted in mount order, after any that were detached earlier.
