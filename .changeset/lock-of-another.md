---
"@waffle-os/runtime": patch
---

A page no longer takes a workspace away from another tab when it means its own disk Worker. That could happen when the page was hidden or left while it started, and came back just as the browser ended its old Worker. Then both tabs said that they lead, until one of them was refused the files. The other tab now notices it before it opens a file, and gets in line again.
