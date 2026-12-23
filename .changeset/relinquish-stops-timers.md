---
"@waffle-os/runtime": patch
---

A volume that lost its storage to another tab frees its memory at once. Its cleanup timers kept its cached files and tree pages in memory until they fired.
