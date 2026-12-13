---
"@waffle-os/runtime": patch
---

Canonical PTYs now echo the configured line-kill key when echo is enabled and the line contains input. With the default settings, Ctrl-U displays `^U` followed by a line break.
