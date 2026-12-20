---
"@waffle-os/runtime": patch
---

Raise the default interrupt module cache capacity to 64 entries (with a 128 MiB cap on bounded shared-memory platforms), statically bundle fork capture with lazy continuation loading, overlap worker bootstrap module imports, and memoize leased program compilation helper loads.
