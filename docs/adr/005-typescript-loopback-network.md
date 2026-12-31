# 005. Run the loopback network in TypeScript

Superseded by [the shared kernel core](014-rust-for-the-kernel-core.md).
The kernel keeps sockets in its shared tables. The [page network API](../network.md)
and outbound connections remain in TypeScript. The rest of this record describes
the previous implementation.

## Context

`runtime.network()` gives guests TCP, UDP and Unix stream sockets inside one page. The first version
kept its byte queues, ports and datagram records in a Rust module. Pages could not run that module as
WebAssembly, because WebKit reserves a large address range for every `WebAssembly.Memory`, so they ran a
JavaScript translation of it over a private `ArrayBuffer`.

The translation cost more than it gave. The runtime was already TypeScript up to the module's edge, so
every send and receive copied through a scratch buffer. Queues came from 4 MiB slabs that stayed until
the runtime closed. One failed allocation ended all loopback traffic for the page. Building it needed a
Rust toolchain, a pinned translator, generated files in the package and a check of the allocator's growth.

The same crate also served native programs through a `socket2` adapter behind the public
`@waffle-os/runtime/network` entry point. Nothing used it.

## Decision

- **One TypeScript engine.** One module owns ports, listeners, pairs and quotas. One
  owns a connected byte stream: queued bytes, credit, half-close and reset. One owns a bound UDP
  port and its receive queue.
- **No public engine.** `@waffle-os/runtime/network` is gone. Pages use `runtime.network()`, and
  `@waffle-os/runtime/adapter/net` exports the connector and resolver types.
- **Loading stays lazy.** The engine arrives with the first `runtime.network()` call. It creates no
  `WebAssembly.Memory`, makes no request of its own and never enters a guest's module graph.

## Memory and failure

Bytes are held in ordinary `ArrayBuffer`s made when they are written and dropped when they are read.
Quotas and credit bound them; see [capacity](../network.md#virtual-network-capacity).

A page can refuse an allocation, so each send has a defined result:

- **Stream sends** return the bytes accepted before memory ran out. If none were, the send fails with
  `ENOBUFS`. The connection stays open, refused bytes use no credit, and the same send can be retried.
- **Datagrams** are dropped whole and the sender gets the full length back. Neither end gets a
  pending error.

A send that only lacks credit still waits, times out or returns `EAGAIN`.

Other kernels were compared first. Linux, FreeBSD and gVisor all drop an incoming datagram they have no
memory for, and the sender succeeds. For TCP, Linux waits for memory or returns what it copied, and
FreeBSD sleeps in the allocator. Linux Unix streams return `ENOBUFS` at once. Waffle cannot wait, because
a browser gives no signal when memory becomes free: a sleeping writer would have nothing to wake it. So
TCP follows the Unix stream rule here, and a program can see `ENOBUFS` where Linux would have waited.

## Consequences

- Preparing the package from source needs no Rust for the network. The
  [relay server](007-native-relay-server.md) and [wafflify](009-rust-for-wasm-tooling.md) keep theirs.
- An allocation failure affects one send or one datagram, not every socket in the page.
- Native programs have no Waffle socket library. They use their platform's sockets.
