---
"@waffle-os/runtime": patch
---

Disposal no longer treats a slow disk as a lost filesystem kernel. While the kernel saves its volumes it reports storage progress, at most every 100 ms as storage calls finish, and each report restarts `filesystem.shutdownTimeoutMs`. A kernel the page hears nothing from for that long, one stuck storage call included, is still stopped and reported. Once disposal begins, failed background saves are left to the final sync, and the filesystems of runtime views are revoked at once.
