---
"@waffle-os/runtime": patch
---

A page in Safari no longer stands still for good, in rare cases, at the end of a runtime that ran programs with adapters. WebKit can block itself when a `MessagePort` that was sent to a Worker is freed while that Worker ends. In WebKit, programs with adapters now start without such a port. In every browser, the one that an adapter's `connect` gives a program is kept until its Worker is gone.
