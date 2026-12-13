---
"@waffle-os/runtime": patch
---

In canonical PTY mode, Ctrl-R now redraws the current input line when echo and extended editing are enabled. The reprint key stays out of the program's input.
