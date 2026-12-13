---
"@waffle-os/runtime": patch
---

Add non-threaded shared-memory `wasm32-wasip1` admission and `SharedGuestBacking` mapper/exec retirement, `runtime_fs` `memfd_create`/seals/`mmap_shared_{attach,detach}` with `/dev/shm` tmpfs, and generic file-scoped `readRects` on `RuntimeFilesystem` and a private VFS port.
