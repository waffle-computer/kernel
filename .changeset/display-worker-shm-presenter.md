---
"@waffle-os/runtime": patch
---

Consolidate display and GPU worker ownership under `browser/display/service-worker.ts` (exported as `@waffle-os/runtime/workers/display` and configured via `workers.display`), keeping one display-owned visible surface registry with lazy WebGPU replay loading, 32/image and 64/runtime software surface ceilings with pixel-memory accounting, a shared WebGL2 SHM presenter (`XRGB8888` and premultiplied `ARGB8888` with retained partial damage), and a page-coordinated `requestAnimationFrame` revision latch API on `RuntimeDisplay`.
