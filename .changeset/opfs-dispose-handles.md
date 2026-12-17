---
"@waffle-os/runtime": patch
---

Disposing a runtime with an OPFS workspace no longer closes each OPFS file handle one at a time. After the final commit, the volume's handles go with its I/O Worker, and the workspace lock is released once the Worker's exit is proven, so the next owner can still open every file. On a Firefox profile stored on disk, each handle close cost 20 to 90 ms, so a runtime holding a 64 MiB volume took 1.4 to 1.6 s to dispose. It now takes about 150 ms. Chromium and WebKit are unchanged.
