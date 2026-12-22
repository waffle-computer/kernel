---
"@waffle-os/runtime": patch
---

Files on an OPFS volume no longer become unreadable after a large file write runs out of storage. This could happen when three things came together: the site had almost no storage left, other files had just been written and were not saved yet, and something read from the volume while `writeFile`, `replaceFile` or `replaceContent` wrote a file of 256 KiB or more. `write()` on a stage from `stageFile()` is also affected when a chunk is 256 KiB or more. The large write failed with "storage is full" or another write error, as it should, and later saves reported success. After that, new files and files saved earlier could fail to read with an I/O error (`B+tree page CRC mismatch`), also after the page was reloaded. In some cases the whole volume no longer opened. A large write that fails now leaves everything else as it was. Volumes that were already damaged are not repaired. Version 0.0.210 has this bug.
