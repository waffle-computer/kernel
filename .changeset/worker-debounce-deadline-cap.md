---
"@waffle-os/runtime": patch
---

Bound the filesystem Worker's background sync debounce to five seconds from the first unsaved change so continuous writes cannot starve automatic saves.
