---
"@waffle-os/runtime": patch
---

After a power cut, a volume near its last file number could give a new file the number of a saved one and overwrite it. When no numbers remain, creating a file now returns `ENOSPC`, also after a restart, and you can still read, change and remove saved files. `/tmp` then keeps its old files until you remove them. It takes about two thousand million new files to get there, or about 2,000 starts that each skip numbers after lost commits.
