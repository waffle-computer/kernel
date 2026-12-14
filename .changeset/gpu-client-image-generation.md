---
"@waffle-os/runtime": patch
---

Add `DisplayGpuClient.signal`, which aborts when that GPU connection ends, and report the connecting image's `generation` and `graphicsEligible` on a local service's `accepted` event, captured at connect time.
