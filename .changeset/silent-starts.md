---
"@waffle-os/runtime": patch
---

A start no longer waits for ever for something that never comes. A Worker that stays silent for 20 seconds, as one that the browser has ended does, is replaced by another one. If the server sends nothing for 20 seconds, the start fails with a `RuntimeFileError` that names a file that is missing. A slow connection has as long as it needs.
