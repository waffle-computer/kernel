---
"@waffle-os/runtime": patch
---

Disposal no longer treats a slow disk as a lost filesystem kernel. While the kernel saves its volumes, each storage call that finishes restarts `filesystem.shutdownTimeoutMs`, whether it succeeds or fails. A kernel that finishes nothing for that long, one stuck storage call included, is still stopped and reported. Once disposal begins, a volume whose background save failed retries it once more, and the filesystems of runtime views are revoked at once.
