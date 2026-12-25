---
"@waffle-os/runtime": patch
---

A page that ended while it was just getting its workspace back could leave the workspace locked for a moment. The next start on it failed with `WORKSPACE_BUSY`. The end now waits until the workspace is free, as it does after every other way to end.
