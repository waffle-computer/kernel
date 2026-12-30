---
"@waffle-os/runtime": patch
---

A workspace that version 0.0.212 or an older one has saved in the browser is no longer passed over. This version can't read it, and used to start an empty workspace under the same name without a word. Now the start fails with `UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt()`. Neither changes the old workspace, so the old version can still open it and copy the files out. Another name works as always.
