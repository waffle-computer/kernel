# Memory groups

This release does not support shared memory between programs, file descriptors in socket messages or `readRects`.

## Lifetime and physical stop

A program can start [threads](guides/threads-and-fork.md) that share its
linear memory. A fork gives the child a separate copy. To move data between
processes use [pipes](processes.md) or [Unix sockets](unix-sockets.md).
See [shared-memory reservations](shared-memory.md) for the memory a page
holds while programs run.
