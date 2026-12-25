---
"@waffle-os/runtime": patch
---

When a page is closed or loaded again before the disk has its last changes, the next page with that workspace says so. Its `onError` gets a `ChangesLostError` that names the workspace and from when to when changes are missing.
