---
"@waffle-os/runtime": patch
---

Some C, C++ and Rust programs that call `mmap`, even only for private memory, have to be built again. This is about programs that were built with Waffle's C library 0.4.20 to 0.4.37 and weren't prepared. They don't start any more: a shell says `Exec format error`, and a page gets `start-failed` with `ENOEXEC`. A message on the console names `mmap_shared_attach` or `mmap_shared_detach` of `runtime_fs`, two calls that the kernel no longer has. Build them with the new C library, or prepare them in their build. A prepared one that maps a file as shared and writable still gets `Function not implemented` from `mmap` until it is built with the new library. None of the programs in `programs-v0.0.44` is affected.
