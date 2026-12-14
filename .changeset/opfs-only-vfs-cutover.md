---
"@waffle-os/runtime": patch
---

Cut persistent browser storage over to OPFS-only with a crash-atomic two-slot OPFS workspace catalog (`<OPFS root>/waffle-workspace-catalog/`), idle OPFS `requestTakeover` support, and `storage: "opfs" | "memory"`, removing IndexedDB, `"auto"`, fencing, and legacy format probes.
