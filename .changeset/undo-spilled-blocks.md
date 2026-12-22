---
"@waffle-os/runtime": patch
---

Running out of storage in the middle of a large file write no longer damages an OPFS volume. `writeFile`, `replaceFile` and `replaceContent` write a file of 256 KiB or more in parts. If a later part found no room while something else was reading from the volume, the next save could write over space that recently written files still used. Files then failed to read with an I/O error (`B+tree page CRC mismatch`), also after the volume was opened again, and in some cases the volume itself no longer opened. A failed write now leaves everything as it was before it.
