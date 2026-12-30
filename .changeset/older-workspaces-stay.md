---
"@waffle-os/runtime": patch
---

This version can't read a workspace that 0.0.212 or an older version saved in the browser. A start under its name fails with `UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt()`. Neither changes the old workspace, so the old version can still open it and copy the files out. Another name works as always.
