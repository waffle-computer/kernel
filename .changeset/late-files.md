---
"@waffle-os/runtime": patch
---

Files whose contents or names come later work on the new kernel: `createPending`, `fillPending`, `servePending`, `registerLazyPaths` and `directoryHandle`. `registerLazyPaths` now asks its loader for one missing name after another, from the prefix downwards, instead of once for the whole path.
