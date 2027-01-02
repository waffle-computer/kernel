---
"@waffle-os/runtime": patch
---

After a power cut, a volume near its last file number could reuse the number of a saved file and overwrite its contents. When no numbers remain, creating a file now returns `ENOSPC` even after a restart. You can still read, change and remove saved files.
