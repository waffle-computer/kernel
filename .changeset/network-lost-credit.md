---
"@waffle-os/runtime": patch
---

Cancelling a `fetch` while its response waits for room no longer sends the guest a leftover head or body record. A preview request that reads what the server sent during the connect now gives that room back, so the server can fill the whole window again. A TCP `MSG_WAITALL` receive larger than 64 KiB that a reset cuts short still returns the bytes it has, and `ECONNRESET` now stays for the next call or `SO_ERROR` instead of getting lost.
