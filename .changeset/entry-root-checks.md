---
"@waffle-os/runtime": patch
---

A filesystem change no longer gets slower with each folder the page watches. After every change made by path, the kernel checked that each folder opened with `filesystem.watch()` or `filesystem.root()` was still where it had been opened. It now checks only the folders whose path that change could have moved, removed or replaced. Watches and roots end in the same cases as before. Folders on a host directory mount are still all checked, because other processes can move them without the kernel hearing of it.
