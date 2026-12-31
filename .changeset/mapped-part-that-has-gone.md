---
"@waffle-os/runtime": patch
---

`onError` no longer hears `could not save mapped part` when a program closes a mapped file while the page looks after it: nothing had failed. When such a save does fail, the error has the right `errno`, so a full disk is `ENOSPC`, and its message says why. The next mapped file no longer waits up to five seconds for its save because another one has failed before. `msync` also waits for the disk when another thread unmaps the file meanwhile.
