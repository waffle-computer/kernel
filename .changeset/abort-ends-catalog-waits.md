---
"@waffle-os/runtime": patch
---

Aborting `workspaces.import`, `export` or `remove` now rejects at once while the call waits for the workspace catalog or for OPFS handles, instead of after as long as 20 seconds. An aborted import deletes its unfinished workspace in the background.
