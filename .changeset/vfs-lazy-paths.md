---
"@waffle-os/runtime": patch
---

Add consumer-agnostic `runtime.filesystem.registerLazyPaths` for on-demand path and prefix materialization across VFS lookups, opens, probes, and executable leases, with per-waiter cancellation and end-to-end `exec_access` cancellation.
