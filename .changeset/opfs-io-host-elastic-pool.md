---
"@waffle-os/runtime": patch
---

OPFS volumes now share a pool of file handles across dedicated page-launched workers. Opening another volume can reclaim idle handles, and a failed close keeps its reservation until the worker exits. If you supply a `workers.fs` factory for OPFS, also supply a `workers.opfsIo` factory that returns a fresh I/O worker.
