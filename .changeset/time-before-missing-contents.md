---
"@waffle-os/runtime": patch
---

If the last save lost file contents, `SavesLost.since` now reports the time of the last change before that save. This also applies when Waffle first detects the loss while saving again.
