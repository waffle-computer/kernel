---
"@waffle-os/runtime": patch
---

The Rust kernel finishes the end of a process when the call that was ending it is cut off, for example by a full stack. Before, such a process kept its files open and its parent waited forever. The same holds for a process on its way to its next program, and for a burial that is cut off.

A program with threads that calls `exec` no longer ends with `SIGKILL` when the Worker in which the next program was going to begin is lost first. It begins in another one.
