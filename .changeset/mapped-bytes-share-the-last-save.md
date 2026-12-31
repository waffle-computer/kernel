---
"@waffle-os/runtime": patch
---

When a page is closed or gives up its storage, changes in mapped files are saved together with the other changes if the volume has room for both. They no longer need a second save, which a slow disk doesn't leave time for.
