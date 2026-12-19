---
"@waffle-os/runtime": patch
---

Clearing the site's data no longer locks the site out of its storage. In Chromium, a page that was open during the clear could leave its files' paths locked until the browser restarted, so every later page failed with `STORAGE_HANDOFF_TIMEOUT`. New storage now gets its own directories, named with a random suffix, so it never uses a path from before the clear. Existing workspaces stay where they are. An open page now also checks its storage when its window gets the focus, so it reports `storage-lost` without waiting for the next save. That now works in Safari too, and in Firefox a page that was opening files no longer keeps the clear from finishing. A tab opened after the clear starts even if an old tab still led the workspace. `STORAGE_RESTART_REQUIRED` now says what helps: clear the site's data again.
