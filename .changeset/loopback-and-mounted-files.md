---
"@waffle-os/runtime": patch
---

With the Rust core, loopback TCP writes no longer hang when the peer has shut down both directions and kept its socket open. A later shutdown after a reset returns `ENOTCONN`.

Calls on mounted files now retry in Rust if another thread closes or replaces the descriptor before the host looks it up. Hard links from a mounted folder report a missing source or an existing destination before the cross-device error.
