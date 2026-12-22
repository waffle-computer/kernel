---
"@waffle-os/runtime": patch
---

A program that waits on, reads or writes an audio stream while the audio mixer fails now always gets `EIO`. Before, it could get `EPIPE`, as if the stream had been closed. A blocked wait also returns as soon as the stream changes. It could miss a change that arrived just before it slept and return up to 10 ms late.
