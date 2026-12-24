---
"@waffle-os/runtime": patch
---

`openTerminal()` and the option `terminal` of a command work on the new kernel. Output that nobody reads stays in the kernel, and the program waits: the page keeps none of it, and nothing wakes the page for it. Keys that find no room wait on the page, at most 64 KiB for each terminal, before the terminal is open as well as after that. Of two commands that start on one terminal at once, the first one gets it, and the other rejects with `EBUSY`.

A command belongs to its terminal from the call of `spawn` on. If that terminal closes before the program has started, the command rejects, and it never gets the next terminal in its place. If it closes later, the program gets `SIGHUP`. With `terminal: true`, every read of the input says that it is over, whatever the program does with the terminal's settings.

The page looks after its words with one timer. Before, each look that found something could leave one more behind.
