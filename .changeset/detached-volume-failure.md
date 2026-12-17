---
"@waffle-os/runtime": patch
---

Disposing a runtime now reports a volume that was detached while still in use and whose writes may not have been saved. If a background commit failed and the volume was then unmounted with `detach: true`, the unmount, the last close and `dispose()` all succeeded, and only an explicit `sync()` on a file or root still open could show the failure. The same happened when the volume's final commit failed after a program closed the last file on it. `dispose()` now rejects with that failure, as it already did for a volume that is still mounted. The volume is closed and its workspace lock released either way.

A volume whose storage I/O Worker died now fails with that cause and its code, not with a general "Publication faulted" error. When a volume's close fails for several reasons, the error from `unmount()`, `close()` or `dispose()` names each of them.
