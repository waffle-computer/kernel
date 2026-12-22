---
"@waffle-os/runtime": patch
---

Disposal no longer treats a slow disk as a lost filesystem kernel. While the kernel saves its volumes, each finished storage call the page sees restarts `filesystem.shutdownTimeoutMs`, whether it succeeded or failed. A kernel the page sees nothing from for that long is still stopped and reported. A single storage call longer than the limit can cause that too. Once disposal begins, a volume whose background save failed retries it once more, and the filesystems of runtime views are revoked at once.
