---
"@waffle-os/runtime": patch
---

`filesystem.watch()` keeps its events when an error comes in the middle of taking them, and a watch no longer ends when the last other watch of the same file is closed while it is being opened. After an error the page goes on looking for changes by itself.

After `kill()`, `deadlineMs` or `onLeaderExit: "stop"` a command's `result` comes with the output that is there, also when a program outside the command keeps that output open. With `terminal: true` too: any program can open such a terminal by its name.
