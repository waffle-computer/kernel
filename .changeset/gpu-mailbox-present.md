---
"@waffle-os/runtime": patch
---

GPU surfaces support WebGPU's `mailbox` present mode, and `wgpuSurfaceGetCapabilities` lists it. A new frame replaces the one that still waits for the screen, so the last frame a program presents is always the one that stays, even if the page was hidden. `fifo` works as before.
