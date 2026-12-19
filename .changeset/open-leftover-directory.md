---
"@waffle-os/runtime": patch
---

A tab from before the site's data was cleared, which still has a file open in the old storage, no longer keeps new tabs from finding or making storage. A clear at the moment a new tab passes over such a directory no longer breaks the site's storage in Chromium.
