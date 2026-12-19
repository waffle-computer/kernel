---
"@waffle-os/runtime": patch
---

A download that `exec` no longer needs now always stops. When a handler changed which program `exec` wants, just as the earlier program had been found, the download of the new one could run to its end even after the process was killed.
