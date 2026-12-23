---
"@waffle-os/runtime": patch
---

Fix four faults in network connections:

- A TCP `MSG_WAITALL` receive larger than 64 KiB that a reset cuts short still returns the bytes it has, and `ECONNRESET` now stays for the next call or `SO_ERROR` instead of getting lost.
- Cancelling a `fetch` while its response waits for room no longer sends the program a leftover part of the response.
- A preview request that reads what the server sent during the connect now gives that room back, so the server can fill the whole 1 MiB window again.
- A page may transfer the bytes it is given, for example to a Worker. The server used to stall after 1 MiB, and a program's write to such a page could report 0 bytes.
