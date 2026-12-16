---
"@waffle-os/runtime": patch
---

Report a damaged OPFS volume as `VfsError` code `CORRUPT_DISK` instead of `EIO`, including a volume whose extent files remain with no `meta` file after a partial site clear, or whose extent file is missing or too short for a committed block. A failed read of the root record keeps its own error (`STORAGE_HANDOFF_TIMEOUT`, `EIO`, `STORAGE_UNAVAILABLE`) instead of becoming a corrupt-disk verdict. Add `workspaces.eraseCorrupt(name)`, which erases a named root whose mount fails `CORRUPT_DISK` so the next boot formats it fresh; it takes the workspace lock without waiting and refuses a volume that opens (`EINVAL`), a newer build's volume (`UNSUPPORTED_FORMAT`) and catalog ids (`EINVAL`). A reclaimed extent file that cannot be removed now fails the reclaim, so diskfs keeps the extent `RECLAIMING` and the next mount removes it.
