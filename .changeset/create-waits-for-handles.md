---
"@waffle-os/runtime": patch
---

Creating or opening OPFS workspaces at the same time no longer fails with `EMFILE` ("Aggregate OPFS handle limit exceeded") while other handles are on their way back. The request waits up to 20 seconds for handles to come free, and stops waiting when its runtime stops or its open is aborted.
