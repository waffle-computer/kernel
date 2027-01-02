---
"@waffle-os/runtime": patch
---

Pass `networkEgress` to `runtime.boot()` to let PID 1 and its descendants open TCP connections and look up names. Every program in the system shares the connector, so check each destination in `connect`.
