---
"@waffle-os/runtime": patch
---

A runtime whose OPFS workspace is cleared or replaced under it, for example by Clear site data, now stops instead of checkpointing into deleted files. Before each checkpoint, and before it opens, creates or removes a volume file, the OPFS I/O worker reads the volume's `meta` through the handle it opened and compares it with every byte it read and wrote there. A missing or different `meta` fails the checkpoint without writing, rejects pending and later calls with `OWNER_LOST`, and reports `filesystem.onOwnershipLost` with reason `"storage-lost"`. Guest system calls that meet a lost volume end with `OWNER_LOST` too, and a loss during startup rejects `ready()` with `VfsOwnerLostError`.
