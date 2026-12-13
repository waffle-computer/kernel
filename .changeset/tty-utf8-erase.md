---
"@waffle-os/runtime": patch
---

In canonical mode, a terminal with `IUTF8` enabled now erases the whole UTF-8 character when you press the erase key. With `IUTF8` disabled, erase still removes one byte.
