---
"@waffle-os/runtime": patch
---

Disposal no longer treats a slow disk as a lost filesystem kernel. While the kernel saves its volumes, every finished storage call restarts `filesystem.shutdownTimeoutMs`. A kernel that makes no progress for that long, one stuck storage call included, is still stopped and reported.
