---
"@waffle-os/runtime": patch
---

A call that waits ends or goes on as the host ABI says when a signal comes that no handler takes. A program without `__waffle_signal_dispatch` gets `EINTR`, and when a dispatcher leaves the signal for later, the call waits on. Other programs of the same Worker always get their turn meanwhile.
