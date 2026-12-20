---
"@waffle-os/runtime": patch
---

Skip starting new Diskfs commits for best-effort kernel background syncs when a volume's storage gate is holding, preventing queued background wakes behind a park from wedging the commit and mutation chains while preserving explicit sync semantics and post-reattach flushing.
