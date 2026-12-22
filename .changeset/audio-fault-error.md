---
"@waffle-os/runtime": patch
---

A program blocked in an audio wait when the mixer fails now gets `EIO`. It could get `EPIPE`, as if the stream had been closed. Audio reads and writes no longer mistake the failure for a closed stream either, though one already under way can still return its usual result, such as `EAGAIN`. A wait on a stream that another thread closes never returns the state of a new stream that took its slot. A blocked wait also returns as soon as the stream changes. It could miss a change that arrived just before it slept and return up to 10 ms late.
