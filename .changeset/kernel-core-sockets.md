---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now also has the calls for sockets and `poll`. Pages still run the core in TypeScript. What programs can notice there, each as on Linux:

- IPv4 and IPv6 are kept apart. A connection or a datagram to `127.0.0.1` no longer reaches a socket that is bound to `::1`, nor one with `IPV6_V6ONLY`, and one to `::1` no longer reaches a socket for IPv4. A server that is bound to `::` still hears both.
- `recvfrom` tells no sender when the socket was shut down and nothing came.
