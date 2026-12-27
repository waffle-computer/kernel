---
"@waffle-os/runtime": patch
---

A saved volume with a damaged block stays writable when a program deletes a whole file beside it, or makes that file shorter. Until now this could also read the block behind the file's own, and when that one was the damaged one, the volume took no more changes. In the same way, a folder can now be read when only the block behind its last file or behind its own names is damaged. And after a power cut at a certain moment, a volume could open without some files that were whole on the disk, and say nothing of it. It now finds them.
