---
"@waffle-os/runtime": patch
---

`openTerminal()` and the option `terminal` of a command work on the new kernel. Output that nobody reads stays in the kernel, and the program waits: the page keeps none of it, and nothing wakes the page for it. Keys that find no room wait on the page, at most 64 KiB for each terminal, before the terminal is open as well as after that. Of two commands that start on one terminal at once, the first one gets it, and the other rejects with `EBUSY`.

The page looks after its words with one timer. Before, each look that found something could leave one more behind.
