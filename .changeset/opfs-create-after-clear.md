---
"@waffle-os/runtime": patch
---

After Chromium clears every storage type for the site, one create, sync handle open or removal through a handle from before the clear breaks the site's OPFS until the browser restarts. A volume now checks its storage before each retry of a contended file open, not only before the first attempt, an open waiting for a held `meta` stops with `storage-lost` once `meta` is gone, and a workspace catalog operation waiting for a held slot rejects with `OWNER_LOST` once the slot is gone. An `InvalidStateError` while resolving a volume's directories or `meta`, or the workspace catalog, now fails, through `workspaces` calls too, with the new `VfsError` code `STORAGE_RESTART_REQUIRED` and the browser's error in `detail`, instead of a generic I/O error. Retrying cannot clear it, so an application can tell the user to close every tab of the site and restart the browser.
