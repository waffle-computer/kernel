---
"@waffle-os/runtime": patch
---

A program with an adapter ends at once when it is killed while the kernel answers one of its system calls, for example with the `kill` that `connect` gets. Before, it could stay in the process list, and after five seconds every program with an adapter in the page ended with it. And while one of these programs is woken again and again, for example by a blocked timer that is always due, the others still get their answers.
