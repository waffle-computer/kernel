---
"@waffle-os/runtime": patch
---

`dispose()` rejects when a program has written something that is lost with the page, also when the page had given its volume to another tab before. Until now it answered as if everything had been saved. A page whose programs only finished deleting files after the last save doesn't count as unsaved any more.
