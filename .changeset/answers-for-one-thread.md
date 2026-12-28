---
"@waffle-os/runtime": patch
---

The Rust kernel discards disk errors meant for a previous thread. It also waits for `fsync` and `sync` when the ticket counter wraps. Page syncs now wait across the signed 32-bit boundary with either core.
