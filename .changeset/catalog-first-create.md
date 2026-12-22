---
"@waffle-os/runtime": patch
---

`workspaces.list()`, `workspaces.open()` and a runtime start no longer fail with `CORRUPT_DISK` when another tab makes the site's first workspace at the same moment. Apparent catalog damage is reported only once a second read, which holds the catalog's lock, finds it too. A tab from before the site's data was cleared can still get the error from `list()` and `open()` in Chromium, until it reloads.

`workspaces.remove()` now also removes a listed workspace whose files are gone. Safari could leave one behind when it suspended a tab during `workspaces.create()`, and only clearing the site's data got rid of it. Once a tab knows that it lost the catalog's lock that way, it also stops before its next catalog write.
