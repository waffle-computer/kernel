---
"@waffle-os/runtime": patch
---

The Rust core can close or shut down a full listener even when many processes are polling all its clients. Every waiting process wakes and edge-triggered watches report the reset once.
