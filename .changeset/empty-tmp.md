---
"@waffle-os/runtime": patch
---

`/tmp` is empty at each start of a runtime with a saved root, and has the mode `01777`. The start doesn't wait until the old files are deleted. Damage in the old `/tmp` no longer stops a start.
