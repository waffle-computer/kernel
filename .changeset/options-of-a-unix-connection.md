---
"@waffle-os/runtime": patch
---

A connection that `accept` takes from a Unix socket no longer has the options of its listener: `SO_RCVTIMEO`, `SO_SNDTIMEO`, `SO_LINGER`, `SO_KEEPALIVE`, `SO_REUSEADDR` and `SO_BROADCAST`. As on Linux, only a TCP connection does.
