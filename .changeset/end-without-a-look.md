---
"@waffle-os/runtime": patch
---

Ending a runtime no longer asks the browser which page has which Web Lock. At that question Chromium ends every page of the site that it keeps for going back and that has a lock, and the programs in that page with it.
