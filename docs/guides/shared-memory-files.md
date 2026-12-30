# File sharing limits

This release does not support shared memory between programs, file descriptors in socket messages or `readRects`.

Programs can read and write ordinary files under `/dev/shm`. This is a
[memory-backed filesystem](../vfs.md#shared-memory-files). It does not map
the same bytes into two programs. `memfd_create` opens a file in memory without a
name, and [seals](../host-abi.md#file-seals-and-mappings) keep it from changing.
Shared mapping imports return `ENOSYS`.

## Read changed rectangles

The page's `openReadFileHandle`, `closeReadFileHandle`, `readRects` and
`createReadRectsPort` calls reject. If the page already has the pixels,
[send a frame](display-and-gpu.md) with `presentShm`.
