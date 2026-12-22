---
"@waffle-os/runtime": patch
---

Let WebKit free a page after a reload. A page that was running a command with a graphics session stayed in memory, about 45 MB for each reload of the Waffle OS console.
