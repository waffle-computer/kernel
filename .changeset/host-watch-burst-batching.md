---
"@waffle-os/runtime": patch
---

Batch burst host filesystem watch notifications in `HostWatches` with leading-edge microtask delivery, an 8 ms / 256-event / 64 KiB burst window, synchronous flushes on `sync`, `drain`, and storage park barriers, and immediate timer cancellation on explicit close and disposal.
