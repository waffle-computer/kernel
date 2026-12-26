---
"@waffle-os/runtime": patch
---

A page that Chromium stops while it ends its runtime no longer keeps its workspace from other tabs. That could happen when the page was hidden while it started. The other tabs then waited until somebody looked at that page or closed it.
