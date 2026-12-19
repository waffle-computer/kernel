---
"@waffle-os/runtime": patch
---

GPU surfaces support WebGPU's `mailbox` present mode, and `wgpuSurfaceGetCapabilities` lists it. A new frame replaces the one that still waits for the screen, so the last frame a program presents is always the one that stays, even if the page was hidden. `fifo` presents as before. It now also reports the validation error of a frame already on screen when the next frame failed first, which used to be lost.
