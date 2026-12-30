---
"@waffle-os/runtime": patch
---

This version can't read a workspace that 0.0.169 to 0.0.212 saved with `storage: "opfs"`. A start under its name fails with `UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt()`. Neither changes the old workspace, so the old version can still open it and copy the files out. Another name works as always. Workspaces of versions before 0.0.169, and those in IndexedDB, are not found, so a start makes an empty one.
