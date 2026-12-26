---
"@waffle-os/runtime": patch
---

In Chromium, the first visit of a site shows its prompt about 30 ms earlier. The browser writes to its disk before it gives a site its first lock, and the page now asks for that lock before it loads the programs instead of after.
