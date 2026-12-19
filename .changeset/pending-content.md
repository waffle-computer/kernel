---
"@waffle-os/runtime": patch
---

Create files with their final metadata before downloading their bytes. Guest lookups return immediately. Opens and executable launches share one download per inode. Use `createPending`, `servePending` and `fillPending` for known files. `registerLazyPaths` now accepts only directory prefixes.

Diskfs can open existing volumes. Once this version commits a change, older runtimes refuse to open the volume.
