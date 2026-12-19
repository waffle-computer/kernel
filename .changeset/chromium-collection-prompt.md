---
"@waffle-os/runtime": patch
---

In Chromium, a page with a small declared memory budget can keep starting programs one after another. Such a page could fill its budget with finished programs' memory, and every later start then failed with `ENOMEM`, because Chromium had no reason to collect that memory. The runtime now makes Chromium collect before that point. This blocks the page for about 40 to 120 ms each time. Pages without a budget and other engines are not affected.
