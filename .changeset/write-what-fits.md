---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a program that writes when there is little room gets what Linux gives it:

- A long write waits until the disk has made room, or fails with `ENOSPC` when the disk takes nothing more.
- A write of any size into a volume that is almost full writes the part that fits.
- A write over pages that are there already needs no room for them.

Reads of 4 KiB and more from a file are faster too.
