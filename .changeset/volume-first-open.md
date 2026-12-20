---
"@waffle-os/runtime": patch
---

Waffle checks OPFS storage again after a file lookup completes. If site data was cleared during the lookup, the worker can report the loss before trying to open the old file, which could leave storage unusable across tabs in Chromium.
