---
"@waffle-os/runtime": patch
---

Two datagram sockets that both set `SO_REUSEADDR` can have the same port, as on Linux.
