---
"@waffle-os/runtime": patch
---

A registered program that imports `runtime_gpu` now starts without a graphics session, and `runtime_gpu.open` returns `-ENODEV`. Calls on a connection return `-EBADF`, as for any unknown connection. Before, the program failed to start with `unsupported import runtime_gpu.open`, so a binary that can draw could not run headless. The same holds in every thread, in children started by spawn, exec or fork, and under a direct grant without `gpu`.
