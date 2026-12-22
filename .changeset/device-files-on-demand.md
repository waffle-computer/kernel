---
"@waffle-os/runtime": patch
---

Programs start from a smaller Worker file in apps built with `waffle()`. The GPU, audio and media code moved to three files of its own, and only a program that uses a device downloads that device's file. Deploy the new `gpu-guest`, `audio-guest` and `media-guest` files with the rest of the build. Other bundlers and inlined Workers are unchanged.

`fork` now fails at once with `EAGAIN` when the child cannot load its code. It used to wait for the restore deadline.
