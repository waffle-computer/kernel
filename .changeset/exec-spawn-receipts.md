---
"@waffle-os/runtime": patch
---

A program that calls `exec` no longer leaves its process directory, pipe registry and first filesystem lane on the page after it exits. The page kept them, about 10 MiB of shared memory per program, until the runtime was disposed. With a custom process host or Worker they also stayed charged to the page's memory budget, so later programs could be refused.
