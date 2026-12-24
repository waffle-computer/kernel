---
"@waffle-os/runtime": patch
---

When a trap or an uncaught exception ends a program, one message about it goes to the program's own stderr: a file, a pipe or the terminal. Before, only the browser's console had it. A pipe that nobody reads holds the program for five seconds at most.
