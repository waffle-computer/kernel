---
"@waffle-os/runtime": patch
---

The libc installer and program builds now find the pinned wasi-sdk through `WASI_SDK_PATH` or its `bin` directory on `PATH`. A missing or incompatible SDK reports the required version and how to configure it before any sysroot download.
