---
"@waffle-os/runtime": patch
---

A page that Chromium stops while it ends its runtime no longer keeps its workspace from tabs that wait for it, as they do with `onBusy: "wait"` and with workspace presence. That could happen when the page was hidden while it started. The other tabs then waited until somebody looked at that page or closed it. A start that doesn't wait still fails with `WORKSPACE_BUSY`.
