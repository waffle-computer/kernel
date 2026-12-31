# File sharing limits

This release does not support shared memory between programs, file descriptors in socket messages or `readRects`.

Programs can read and write ordinary files under `/dev/shm`. This is a
[memory-backed filesystem](../vfs.md#shared-memory-files). It does not map
the same bytes into two programs. `memfd_create` and shared mapping imports
return `ENOSYS`.

## Read changed rectangles

The page's `openReadFileHandle`, `closeReadFileHandle`, `readRects` and
`createReadRectsPort` calls reject. If the page already has the pixels,
[send a frame](display-and-gpu.md) with `presentShm`.
