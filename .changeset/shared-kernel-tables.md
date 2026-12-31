---
"@waffle-os/runtime": patch
---

Share table readers and lock waits across the kernel and its Workers. Writers release the lock between steps without an extra delay. The page publishes shared memory limits directly through the kernel's core.
