---
"@waffle-os/runtime": patch
---

The browser test runner no longer fails a teardown because the kernel needs more than five seconds to finish ending a browser process it has already killed. It waits up to 40 seconds for a process that is already exiting, and still fails after five seconds if one keeps running.
