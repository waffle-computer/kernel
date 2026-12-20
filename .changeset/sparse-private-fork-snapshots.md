---
"@waffle-os/runtime": patch
---

Pack private continuation `fork()` memory snapshots into 4 KiB sparse non-zero pages (falling back to a full dense buffer above 75% occupancy) and overlap private child restore preparation with parent unwind and capture.
