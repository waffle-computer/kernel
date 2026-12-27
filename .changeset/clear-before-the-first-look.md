---
"@waffle-os/runtime": patch
---

A page notices that its site's data was cleared also when that happens right after a runtime has started. It could miss the clear until then, and when the browser also kept the disk Worker from closing its file, `dispose()` waited for the whole `shutdownTimeoutMs`. `eraseCorrupt` could wait for ever in that case.
