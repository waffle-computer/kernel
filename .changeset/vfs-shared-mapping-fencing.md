---
"@waffle-os/runtime": patch
---

Keep shared file mappings in request order across the last unmap. Retiring a producer now cancels queued attaches so they cannot leave a live mapping behind.
