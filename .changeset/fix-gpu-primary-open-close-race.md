---
"@waffle-os/runtime": patch
---

Ensure `DisplayService` always emits `gpuOpened` for admitted primary GPU connections even when the guest closes the connection before notification runs.
