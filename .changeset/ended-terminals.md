---
"@waffle-os/runtime": patch
---

In Safari, a runtime that has ended no longer stays in memory because a terminal was opened in it. Until now each kept its shared memory, at least 75 MB, and a Worker for as long as the page was open. The same goes for terminals of another tab, and for each response of a preview.
