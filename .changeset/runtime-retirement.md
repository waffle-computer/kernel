---
"@waffle-os/runtime": patch
---

`runtimeAvailability()` reports whether this page can start a runtime after a failed startup or disposal. Workspace presence now waits for the previous runtime to release the page before calling `start` again. Hiding the page, following another leader or leaving cancels that wait.
