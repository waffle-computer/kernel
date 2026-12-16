---
"@waffle-os/runtime": patch
---

A runtime whose OPFS workspace is cleared or replaced under it, for example by Clear site data, now stops instead of checkpointing into deleted files. Before each checkpoint, and before it opens, creates or removes a volume file, the OPFS I/O worker resolves the volume's `meta` file again and checks with `isSameEntry`, size and open-intent token that it is the file it holds open. A missing or different `meta` fails the checkpoint without writing, rejects pending and later calls with `OWNER_LOST`, and reports `filesystem.onOwnershipLost` with reason `"storage-lost"`.
