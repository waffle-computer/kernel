# Runtime-scoped networking

Programs in one runtime share a loopback network. A guest can listen on
port 3000 without taking port 3000 on the computer. Another tab has its own
ports, even when both pages come from the same site.

## Choose a connection

- Link [Waffle libc](wasi-libc.md) with `waffle-sockets.o` to use TCP,
  UDP or [Unix stream sockets](unix-sockets.md) in a program.
- Use [a preview](preview.md) to reach a guest server from a browser.
- Use [`network.lookup`](network-lookup.md) to resolve a name on the page.
- Give a command [outbound connectors](#outbound-connectors) when it
  needs to reach other computers.

Call `await runtime.network()` for the page API. It returns the same network
on later calls. The program's socket calls go through the kernel.

## Listener snapshots

`network.getListenerSnapshot()` returns the TCP listeners of all programs. Each entry has the
port, also when the kernel chose it, the bind address and family, and the owner: its PID and
its job, which is the PID of the first process of the command. Filter by `listener.owner.job`
after checking `listener.owner.kind === "process"` to observe the ports of one command. A
rejected bind never appears. A listener is there until the last process that holds it closes
it or ends. When a server has forked and ends first, its child is the owner from then on.

`network.subscribeListeners(callback)` returns an unsubscribe function. Read the
initial snapshot with `getListenerSnapshot()`. The callback runs soon after a change
and can read the latest snapshot. Several changes can share a notification. Each
snapshot and its entries are immutable. The array keeps its reference until the
listeners change.

`network.resolveListener(listener.route)` returns the owner-side route for HTTP
requests or raw TCP connections. The handle carries the runtime ID, actual port,
and bind generation. Its value stays stable while the listener is bound. Closing
and rebinding the same port gives the new listener a different handle. A retained
route also checks the binding when it opens a connection.

Snapshots are scoped to the runtime on one page. A host can send their data to a
peer tab using its own transport, including the separate `network.runtimeId` when
the snapshot is empty. Routing still runs in the originating runtime. A peer that
takes over starts its own listeners and publishes its own handles. A host that
tracks remote snapshots uses its ownership lifecycle to remove a departed page's
last snapshot, since a closed page may exit before sending an update.

## Browser TCP addresses

Use `127.0.0.1` for IPv4 loopback or `::1` for IPv6. A wildcard bind
(`0.0.0.0` or `::`) still listens only inside this runtime. Ask for port
zero to have the kernel choose a free port. A preview connects to the
guest listener through the runtime. The peer address a program sees
belongs to this virtual network.

## Socket contract

[The socket ABI](host-abi.md#kernel-posix-sockets-runtime_net) describes the
address formats, calls and options. Use `poll` or `epoll` to wait for a
nonblocking socket. A writable socket after `connect` can also mean the
attempt failed. Read `SO_ERROR` before using the connection.

## Outbound connectors

Pass `networkEgress` to the command that needs it. Children inherit the
command's access. If you pass `networkEgress` to `runtime.boot()`, every
program in the system shares it, so decide which destinations to allow in
`connect`.

This example assumes your app supplies `connect` and `resolve` and has installed `git`.

```ts
await runtime.run("/usr/bin/git", ["fetch"], {
  networkEgress: { connect, resolve },
})
```

- `connect(target, signal)` opens a TCP stream. It returns `readable`,
  `writable` and the actual remote address in `remote`. A numeric destination
  can have names from recent DNS answers in `target.names`. Check the
  destination against your own policy. A name stays for the lifetime of its
  answer and for at least 120 seconds, also when that lifetime is 0. An address
  keeps only two names and a command 4,096 addresses, so a name can go earlier.
  The address may also no longer belong to the name. If your policy allows
  names, resolve the name again and connect only if the address is in that
  answer and isn't private. The Waffle relay does this for each connection.
  When a write to `writable` fails, the program still gets what `readable`
  has. If `readable` then ends with an error, that leaves one pending
  `ECONNRESET`. A write takes it, a read behind the last byte, or `SO_ERROR`.
  If `readable` closes, the program reads the end. A write right after that can
  still succeed and is dropped. Once Waffle has closed its side of the socket,
  writes fail with `EPIPE`. So when the connection is lost, end `readable` with
  an error.
  After the failed write, Waffle resets the connection when for ten seconds no
  bytes come and the program makes no room for the next piece. A piece of up to
  4,096 bytes needs room for all of it. The program keeps what is in its socket,
  at most 64 KiB, and the rest is lost.
- `resolve(query, signal)` takes one DNS wire query and returns the reply
  bytes. The transaction ID and question must match. See
  [name resolution](host-abi.md#name-resolution).

Keep credentials on the page. Honor cancellation while opening a connection
and after it opens. [The relay client](../packages/waffle-relay/README.md)
can supply the connection to a server outside the browser.

## UDP and DNS

UDP works between programs on loopback. The kernel can forward DNS through
`resolve`. It does not forward arbitrary UDP datagrams to other computers.

## Virtual network capacity

The runtime has room for 1,024 sockets. A stream connection also needs two
pipes. A server that leaves accepted connections open can exhaust either
resource. Close both ends when you finish. [Event limits](host-abi.md#event-limits)
apply to watches on sockets too.
