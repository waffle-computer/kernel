---
"@waffle-os/runtime": patch
---

Add optional `webgpu?: boolean` (default `true`) to `RuntimeSupportOptions` so callers of `probeRuntimeSupport({ webgpu: false })` can skip WebGPU adapter and device creation while keeping the live module-Worker and `SharedArrayBuffer` check intact.
