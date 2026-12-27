---
"@waffle-os/runtime": patch
---

In Chromium, the first visit of a site shows its prompt about 30 ms earlier. The browser writes a new site to its disk before it gives it the first lock, and the page now has it do that while the programs load.
