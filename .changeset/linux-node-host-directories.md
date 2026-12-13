---
"@waffle-os/runtime": patch
---

On Linux, `nodeWorkers()` can mount one host directory below the guest root. Use `runtime.mounts.mount({ type: "host", at: "/work", hostPath })` to keep the default filesystem layout. The filesystem worker loads the driver on first use.
