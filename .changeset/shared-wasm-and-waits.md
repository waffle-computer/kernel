---
"@waffle-os/runtime": patch
---

Shared memory budgets now count the kernel's tables and threaded programs under the shared WebAssembly memory setting. Changing a descriptor to nonblocking no longer ends an eventfd, timerfd, signalfd or socket read when another reader gets the data first. Long socket writes also keep waiting for room, while each new number in an eventfd `writev` checks the flag again.
