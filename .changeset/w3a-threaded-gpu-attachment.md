---
"@waffle-os/runtime": patch
---

Admit multi-threaded WebGPU processes with pre-shared single-connection transport backing, per-thread graphics attachment ports, full-import `runtime_gpu.completions()` reader exclusion (`-EBUSY`), and decoupled threaded runtime memory admission up to 256 MiB bounded by the page reservation ledger.
