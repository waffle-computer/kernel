---
"@waffle-os/runtime": patch
---

Node starts Preview 1 Workers from a single bundled entry so each new Worker no longer has to load the runtime module graph file by file.
