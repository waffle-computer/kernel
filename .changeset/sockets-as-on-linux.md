---
"@waffle-os/runtime": patch
---

Repairs to sockets, found while their calls are written once more in Rust. Each of these is now as on Linux.

Threads that wait:

- `shutdown` ends a `send` of another thread that waits for room, with `EPIPE`.
- `shutdown` of a listener works. It ends an `accept` that waits, with `EINVAL`, and nobody can connect any more.
- `shutdown` fails with `ENOTCONN` when both sides of a TCP connection have ended it already.
- `poll` and `epoll` hear of every error and hang-up of a socket, also when they wait for nothing else.
- `epoll` goes on telling of a connection when another one that it watches has ended.
- A datagram that nobody takes ends the `recv` and the `poll` of other threads with `ECONNREFUSED`.
- A second `listen` with a longer queue lets a `connect` in that waits.
- A call keeps the time limit that its socket had when the call began.

Unix sockets:

- A path may have bytes that aren't UTF-8. `connect` needs the right to write to the file, and `open` of it fails with `ENXIO`.
- `accept` and `getpeername` tell the name of the other side, and a connection keeps its own.
- A `send` that waits fails with `ECONNRESET` when the reader closes with unread bytes, and with `EPIPE` when it no longer reads.

Addresses and options:

- A connection keeps its port. Another socket can have it at the same time only with `SO_REUSEADDR` on both.
- A `connect` finds the socket that listens, also when others have the same port.
- Two sockets can have the same port when both have `SO_REUSEADDR` and neither listens.
- `listen` fails with `EADDRINUSE` when somebody else listens at the port, or has it without `SO_REUSEADDR` on both.
- `SO_REUSEADDR` no longer lets two Unix sockets have the same name.
- `listen` with a queue for N connections takes one more.
- `IPV6_V6ONLY` works. Whoever talks by IPv4 has an address like `::ffff:127.0.0.1` for a socket of IPv6.
- A socket refuses the addresses and options of another family.
- `connect` with `AF_UNSPEC` lets a datagram socket go from its peer.
- A datagram by IPv6 may have 65,527 bytes.
- `getsockopt` tells `SO_LINGER` as it was set, and cuts a value to the room that there is.
- `getsockname` and `getpeername` fail with `EFAULT` when there is no place for the address.
