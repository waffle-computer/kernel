---
"@waffle-os/runtime": patch
---

`filesystem.root()` works on the new kernel: folders that no path and no link leads out of, open files, locks that programs share, and files and links that are replaced in one step. A program that swaps a directory for a link at any moment can't lead the page to a file of the system.

A replaced file has a receipt that survives a crash, so a page can ask with `reconcile()` whether its last request got through, or make it again. A `RevisionReader` fails with `ESTALE` once its file has changed, because the kernel keeps no old bytes. `replaceContent`, `createPending`, `fillPending`, `watch` and `rename` with `exchange` aren't built yet.
