---
"@waffle-os/runtime": patch
---

Pipes reclaim writer slots and mapped pages after a Worker is confirmed stopped. Concurrent writers in one process can share a pipe without overwriting each other's bytes, and competing readers preserve write order.
