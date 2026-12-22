---
"@waffle-os/runtime": patch
---

On Linux, the browser test runner no longer fails a teardown because the kernel needs more than five seconds to finish ending a browser process it has already killed. A process that is already exiting gets up to 40 seconds, or until the caller's own cleanup deadline if that comes first. One that keeps running, or whose state cannot be read, still fails after five seconds.
