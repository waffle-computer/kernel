---
"@waffle-os/runtime": patch
---

A program with JavaScript of its own now stands still when it is stopped with `SIGSTOP`, `SIGTSTP` or Ctrl+Z: nothing that it does reaches anybody until `SIGCONT`, and its parent hears of the stop only then. Before, it went on, and a program that stopped itself could be over before its parent looked.

`filesystem.watch()` keeps its events when an error comes in the middle of taking them, and a watch no longer ends when the last other watch of the same file is closed while it is being opened. After an error the page goes on looking for changes by itself.

After `kill()`, `deadlineMs` or `onLeaderExit: "stop"` a command's `result` comes with the output that is there, also when a program outside the command keeps that output open.
