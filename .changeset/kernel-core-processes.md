---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now also has processes, threads, signals, pipes, descriptors and all calls for files. Pages still run the core in TypeScript.

Some repairs hold with that one too:

- A read or write of nothing fails with `EBADF` or `EISDIR` where a longer one would, as on Linux.
- `stat` counts the room that a file takes in whole pages of 4 KiB.
- A program that opens a directory only to list it, as Go and Zig programs do, needs the right to read it, as on Linux.
- A limit of no descriptors holds.
- The CPU time of a process counts on after 12 hours.
- A call that something has woken gets that before a signal handler runs.
- Programs that share a Worker and wait for the same thing go on in turns.
- An app that works in a folder with the sticky bit no longer takes other users' files away there.
- When the page removes a tree by a path that goes through a link, a folder in it that the programs' user may not read fails with `EACCES`, unless it is empty.
- A range lock that an app waits for in its folder keeps the range from the beginning of the call, whatever happens to the file meanwhile.
- `posix_spawn` gives a child its signals, session and group in one change.
