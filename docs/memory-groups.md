# Memory groups

Programs in one linear memory, and the option `memoryGroups`, are not built yet. Programs can
share the bytes of a file with a [mapping](guides/shared-memory-files.md).

## Lifetime and physical stop

A program can start [threads](guides/threads-and-fork.md) that share its
linear memory. A fork gives the child a separate copy. To move data between
processes use [pipes](processes.md), [Unix sockets](unix-sockets.md) or a
[mapped file](guides/shared-memory-files.md).
See [shared-memory reservations](shared-memory.md) for the memory a page
holds while programs run.
