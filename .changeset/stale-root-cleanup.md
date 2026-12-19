---
"@waffle-os/runtime": patch
---

After a failed workspace open, Waffle checks that its storage root is still current before cleaning up. In Chromium, even looking up a directory through an old root after a site data clear can delete files another tab has just saved.
