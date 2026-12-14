---
"@waffle-os/runtime": patch
---

Keep shared file offsets unchanged when a read reply is discarded or an append writes no bytes. Report streamed writes under the names they had before a concurrent rename or unlink.
