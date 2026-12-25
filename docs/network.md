# Runtime-scoped networking

`await runtime.network()` returns one lazy network capability per `createRuntime()`.
Each guest worker borrows a distinct helper and ring. Helpers share localhost on
the runtime owner's event-loop thread. Each helper holds its listeners and sockets
until they close or the helper is disposed. Networking does not activate process services.

## Choose a connection

- For a guest TCP or UDP server, bind a virtual loopback address. A browser
  page reaches guest HTTP through a [preview router](preview.md).
- For a local service, use `network.listenLocal` with a directory lease.
  [Unix sockets](unix-sockets.md) can carry file descriptors and peer credentials.
- `await network.lookup(hostname, options)` checks IP literals and the runtime
  root's `/etc/hosts`, and then asks the `resolve` of the supplied egress policy.
  See [name lookup](network-lookup.md).
- For external destinations, supply [outbound connectors](#outbound-connectors).
  The runtime does not bind an operating-system port.

## Launcher wiring

```ts
import type { Runtime } from "@waffle-os/runtime"
import { NetHost, createRing } from "@waffle-os/runtime/adapter/net"

// On the runtime owner's event-loop thread, for each admitted worker:
const network = await runtime.network()
const ring = createRing()
const helper = network.createHelper({ ring, fetch: fetchPolicy, hooks: previewHooks })
// Forward this worker's NetRequests to helper.handle(request).
// Give the ring to the worker through its normal startup message.

// Inside that worker, with its existing outgoing request transport:
const host = new NetHost(ring, sendNetRequest, writeGuestFile, { shared: true })
```

The names `fetchPolicy`, `previewHooks`, `sendNetRequest` and `writeGuestFile` are
consumer callbacks. Preview hooks register and unregister this helper with the
existing `PreviewRouter`. External fetch policy remains injected.

`helper.changeFile(path, contents)` and every raw preview connection's `write(bytes)`
copy the bytes they accept before queuing them. In both shared and standalone modes,
you can reuse a `Uint8Array` or Node `Buffer` as soon as the call returns.

Pass the admitted launch context as `owner` to `createHelper` or
`createPreview1Network` to associate the helper with a process and job. Waffle
copies the PID and job and registers cleanup with that process image's revocation
hook. A helper created without a launch context has a manual owner. Its launcher
disposes it when the worker exits.

To let a guest use pathname sockets, also pass a `pathScope` to `createHelper`. See
[Unix-domain stream sockets](unix-sockets.md).

Shared hosts send bind, connect and write commands through their existing sender.
A private shared reply buffer lets the worker wait for the helper's answer.
Incoming bytes, accepts, EOF and writable notifications use the existing ring.
This requires a worker that may use `Atomics.wait`, plus a helper on a different,
responsive event-loop thread. Do not put a shared host on the browser main thread
or put its helper on the blocked guest thread. These calls do not introduce a
second process broker, a second ring consumer or guest-engine bindings.

Omitting `{ shared: true }` retains standalone, in-host pipes. That mode has no
cross-worker namespace. It is a separate capability choice, not version detection.
Do not mix standalone and shared hosts inside one runtime's shared network.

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

Browser TCP listeners belong to a runtime-local virtual loopback network, not an
operating-system interface. A listener retains its bind address and family.
`localAddr()` on a connected socket reports its concrete virtual endpoint, not
the listener wildcard. `peerAddr()` reports the other virtual endpoint.

Supported binds are `127.0.0.1`, `0.0.0.0`, `::1`, and `::`. IPv6 loopback and
unspecified addresses also accept expanded notation and report canonical text.
`localhost` selects IPv4 loopback. An empty bind retains the existing IPv4-any
default. Non-loopback binds always return `UNSUPPORTED` with `ENOTSUP`. No operating-system
interface or external TCP listener is created. Numeric loopback aliases, IPv6 brackets and
expanded notation always stay inside the virtual namespace, even with a connector configured.

An IPv4 bind accepts IPv4 connections. `::1` accepts IPv6 connections. `::` accepts
both families. Its accepted IPv4 sockets report IPv6 mapped loopback addresses,
`::ffff:127.0.0.1`, while the IPv4 client still reports `127.0.0.1`. Connections to
wildcard destinations use loopback in that destination family. A family mismatch
returns `ECONNREFUSED` before allocating a socket or client port.

Each port still has one runtime-wide reservation across both families. Binding
the same port to separate IPv4 and IPv6 listeners is not supported. Standalone
hosts keep their existing per-host pipes and use the same address rules.

Host-side preview connections choose the listener's virtual loopback family.
These addresses describe the preview bridge, never the physical HTTP visitor's
IP address. The preview router selects listeners by virtual port. Guest HTTP fetches instead
retain their URL destination family, including mapped IPv4 accepted endpoints. An
incompatible destination returns a terminal `ECONNREFUSED` fetch error without
allocating a connection or falling through to the external fetch transport.

## Socket contract

- Loopback aliases share one port space. Non-loopback TCP remains unsupported unless the page
  explicitly injects a `NetConnect` policy into the helper. The connector receives the original
  hostname and port and returns a Web Streams duplex plus the actual remote address.
  Listeners retain their bind family. IPv6-any listeners accept both families and
  report mapped IPv4 endpoints.
- Loopback bind and connect report conflicts and refused connections synchronously.
  Port zero allocates an unused port from 49152 through 65535.
- Accepted handles belong to the listener's helper. Their peer address matches
  the connecting handle's local address, mapped for an IPv4 connection accepted by
  an IPv6-any listener. Numeric handles may coincide across hosts.
- Each TCP receive direction holds at most 1 MiB of unread data. Writes may be
  partial or return `AGAIN`. Reading releases capacity and wakes the writer's ring.
- Shared HTTP fetches retain socket credit while parsed body bytes wait for the
  existing 512 KiB fetch window. Only guest reads acknowledge that window. Pausing
  a reader therefore bounds parser-owned response copies too; cancelling the fetch
  closes its socket and wakes its blocked peer. This applies within one helper and
  between helpers. A host-side `ConnectionSink.data` or `PreviewSink.data` may return
  a `Promise<void>` to defer input credit until its downstream consumer is ready.
- A failed listening hook rolls back the reservation and preview registration
  through the stopped hook. Caller request accessors are read before admission;
  revocation from an accessor or hook cannot create a new listener or connection.
- Calling `close()` on a raw preview connection stops new writes immediately.
  Loopback TCP sends queued bytes in order before EOF, waiting for the server to read
  if its receive window fills. Disposing the network helper or rejecting a pending
  receipt interrupts that wait. During this drain the sink receives no more `data` or
  `end` callbacks, but it can still receive one `error` if delivery fails.
- On loopback TCP, a final HTTP response can end an upload early, even when the server
  stops reading the request.
- Shutdown sends EOF in one direction; replies can still travel in the other.
  After a clean TCP close the first nonempty peer write succeeds and draws a reset. Later
  writes fail with `EPIPE`. Normal HTTP completion and orderly WebSocket close use this path.
  Cancelling a virtual fetch, rejecting a receipt or disposing the network helper resets
  the connection. The server sees `ECONNRESET` once, or `EPIPE` if it received FIN first.
  A partial send still returns the number of bytes accepted.
- Closing a listener resets queued accepts, which read `ECONNRESET` as in Linux, but does not
  close accepted sockets.
  Closing an accepted socket does not stop its listener.
- Guest UDP sockets (`SOCK_DGRAM`) carry whole datagrams. Their ports are separate from TCP's
  and exclusive across aliases, wildcards and families. A datagram that does not fit the
  receiver's `SO_RCVBUF` is dropped; a connected send that nobody receives reports
  `ECONNREFUSED` on the next call. External destinations go through the process's `datagram`
  egress and return `ENETUNREACH` without one. See
  [Kernel POSIX sockets](host-abi.md#kernel-posix-sockets-runtime_net).

Call `host.dispose()` for cooperative guest shutdown. Always call `helper.dispose()`
when its worker exits, crashes, fails admission or is terminated, even when the
worker cannot run its own cleanup. `runtime.dispose()` also releases remaining helpers after its existing filesystem
and physical worker-stop fences, before disposing the process host and filesystem.
A failed filesystem fence retains network ownership rather than killing live
consumers. Retained factory/helper operations reject after disposal begins;
helper disposal stays idempotent. The helper removes its listeners, rejects its queued accepts, closes its own
connections and signals peers. It never disposes another helper or namespace.
Worker termination alone cannot invoke page-side cleanup; the launcher owns that
exit hook. Host disposal also stops its ring watcher.

Low-level standalone users first await `NetNamespace.create()`, exported by
`@waffle-os/runtime/adapter/net`, then pass that initialized namespace as the required
fourth argument to `new NetHelper(ring, fetch, hooks, namespace)`. They dispose their
helpers before disposing the namespace. Each namespace is separate, with its own
ports, listeners and connections. Runtime consumers must use `await runtime.network()` instead of creating a second namespace
or a module-global runtime registry. Bun launcher attachment and its physical
worker-exit hooks are separate consumer work.

The shared namespace is smaller than another broker layer. Existing per-worker
messages carry commands, existing rings carry replies and data, and helpers route
ordinary owned socket objects. No additional cross-thread registry is needed.

## Preview 1 listeners

A page-owned `createPreview1Network(runtime, { sockets })` launch can bind
`{ fd: 3, socket: { listen: { host: "127.0.0.1", port: 4321 } } }`.
The same runtime's Bun-shaped `NetHost` peers connect through the existing virtual TCP namespace.
No OS listener, DNS lookup, inbound relay, or second runtime is involved.

The guest uses standard `sock_accept(fd, flags, out_fd)`. Its listener's `FDFLAG_NONBLOCK`
controls whether an empty accept waits or returns `AGAIN`. The call's flags separately select
blocking or nonblocking I/O on the accepted descriptor. `poll_oneoff` FD_READ observes pending
accepts without consuming them. Closing a listener rejects queued connections but does not close
accepted descriptors. The [host ABI](host-abi.md#preview-1-launch-sockets) lists rights, errors,
validation, and lifetime rules.

## Outbound connectors

The page can supply an `egress` record alongside its fetch policy. Its `connect` serves outbound
TCP and its `resolve` serves the helper's [name lookups](network-lookup.md):

```ts
import type { NetConnect, NetResolve } from "@waffle-os/runtime/adapter/net"

const connect: NetConnect = appConnect
const resolve: NetResolve = appResolve
const helper = network.createHelper({ ring, fetch: fetchPolicy, egress: { connect, resolve } })
```

`appConnect` is trusted page code. It receives `{ host, port }` with the original unresolved
host and an `AbortSignal`. It returns `Promise<NetOutboundStream>` with `readable`, `writable`,
and the actual remote `PeerAddr`. The record is copied once when the helper is created.
Low-level `NetHelper` construction accepts the same connector as its optional eighth argument.
No connector function, stream, token or carrier object crosses into the guest worker.
Waffle imports no relay or carrier implementation. See [ADR 006](adr/006-outbound-tcp-through-an-injected-connector.md).

The synchronous helper reply is `TCP_PENDING = 1` with local port 0. The host returns a handle,
then receives either `Kind.Open = 12` with `{ local, peer }` or `Kind.Error`. While pending,
reads and writes, including empty writes, return `AGAIN`. Address calls fail with `ENOTCONN`.
An empty write returns 0 after open and `ERROR` after failure. The failure is available through
both the handle's error and `error(0)`. Pre-open error codes are `EACCES`, `ECONNREFUSED`,
`ENOTFOUND`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH` and `ECONNRESET`.
Unknown errors and post-open failures map to `ECONNRESET`. Guest errors carry the requested
host and port, not private connector diagnostics.

Each receive direction admits at most 1 MiB of unread guest bytes. The helper stops pulling
when that credit is exhausted and resumes only after `tcp-read` acknowledgements. A connector
must supply bounded, pull-driven chunks and bound its own upstream queues. Guest writes accept
at most 1 MiB of unsettled bytes, with partial writes or `AGAIN` at the limit. A settlement
publishes `Kind.Writable` when capacity returns. One writer preserves accepted byte order.

Shutdown closes that writer after accepted bytes, including when shutdown arrives before open.
Target EOF produces `Kind.End`, but guest writes remain allowed. Guest close flushes accepted
writes and cancels reads without aborting an established connector. Closing while pending aborts
the connect signal. Helper disposal aborts the signal, writer and reader immediately, including
a graceful close still draining. The connector's streams stay locked after the connection ends.
The connector owns its underlying socket cleanup and drain deadline.

Loopback connects never invoke this function. Non-loopback listeners remain unsupported. The
connector resolves names at connect time; `lookup` resolves them through the record's `resolve`.
The request preserves the guest's unresolved hostname or IP literal. While connecting,
`peerAddr` and `localAddr` fail with `ENOTCONN`. After `Open`, `peerAddr` reports the
connector's actual remote address and port. `localAddr` reports `0.0.0.0:0` for IPv4 or
`[::]:0` for IPv6. It never exposes the connector's physical local endpoint.

Give a command such a record with the option `networkEgress` of `runtime.run()` and
`runtime.spawn()`:

```ts
await runtime.run("/usr/bin/git", ["fetch"], { networkEgress: { connect, resolve } })
```

All programs that the command starts have it too, and no other command has. A program of a
command without it gets `ENETUNREACH` for other computers. Waffle copies the record when you
start the command. When the last program of the command has ended, its way out is closed. See
[Outbound egress](host-abi.md#outbound-egress).

What a program has sent before it closes a connection or ends still goes out. Waffle writes it to
the `writable` of your connection in pieces of at most 64 KiB. For each one `writable` has 10 seconds
per 16 KiB or part of it, so at most 40 seconds. After that Waffle gives the connection up: it aborts
`writable` and the `signal` that `connect` got, and cancels `readable`. A program that keeps its
connection open can wait for as long as it likes. `runtime.dispose()` gives up all connections at
once.

DNS goes to a kernel forwarder at `127.0.0.1:53`, which forwards each query to the record's
`resolve`; see [Name resolution](host-abi.md#name-resolution). No program can bind that port.
The `signal` that `resolve` gets is aborted after two seconds, when the program that asked closes its
socket or ends, and on `runtime.dispose()`.

An IPv4 address in its form for IPv6 is treated as the IPv4 one: `::ffff:127.0.0.1` is this computer,
and your `connect` gets `192.0.2.1` for `::ffff:192.0.2.1`.

## UDP and DNS

A virtual UDP bind reserves a datagram endpoint. The kernel keeps datagram
boundaries, including zero-length messages. External UDP needs a separate
grant. Granting outbound TCP alone does not enable UDP or DNS.
The optional `@waffle-os/relay` package supplies authenticated transports.
See [UDP and DNS grants](adr/008-guest-udp-and-dns-through-the-relay.md).

## Loopback fetch

An `http:` fetch reaches a virtual HTTP listener when its host names this machine by the same rule `connect` uses: `localhost`, `localhost.`, 127.0.0.0/8, `::1`, IPv4-mapped 127.0.0.0/8, `0.0.0.0` or `::`, and a listener holds the port. Any other fetch goes to the injected `NetFetch`.

`NetHelper` applies Fetch redirect policy before publishing a response head to `NetHost`.
The same policy handles virtual HTTP listeners and injected `NetFetch` responses.

- `follow`, the default, resolves relative `Location` values against the current URL and follows at most 20 redirects.
- `manual` returns the redirect response without following it. Virtual responses retain their status, headers and body rather than becoming browser `opaqueredirect` responses.
- `error` fails the fetch on a redirect status, even when `Location` is absent.
- Redirect statuses are 301, 302, 303, 307 and 308. POST changes to GET for 301 and 302. A 303 changes methods other than GET and HEAD to GET. These changes discard the body and its content headers. Other redirects replay the snapshotted request body.
- Cross-origin hops remove authorization and cookie headers. Destinations must use HTTP or HTTPS and cannot contain URL credentials.
- Each hop selects a current virtual listener or calls the injected network policy. External policy calls receive `redirect: "manual"` so hidden redirects cannot bypass the helper's destination checks or loop limit.

Redirect failures carry Bun's error codes in the `code` field of the guest's error record, with Bun's message (`<code> fetching "<url>". For more information, ...`, naming the requested URL):

- `UnexpectedRedirect`: a redirect status under `error`, with or without `Location`.
- `UnsupportedRedirectProtocol`: a followed `Location` with a scheme other than HTTP or HTTPS, such as `file:` or `data:`.
- `RedirectURLInvalid`: a `Location` that does not parse as a URL, with the message `RedirectURLInvalid: Redirect URL in Location header is invalid.`

A browser's native Fetch can hide a redirect's status and `Location` as an `opaqueredirect` response. The helper cannot follow that response. `error` fails with `UnexpectedRedirect` and `follow` fails with a plain `TypeError`; `manual` retains the browser response. Embedders that need external redirects must supply a policy that exposes redirect heads. Waffle does not retry with a less restrictive network policy.

Intermediate bodies are cancelled rather than buffered. Cancellation closes the virtual peer or aborts the pending external request. Final bodies keep the existing Fetch acknowledgement window and virtual TCP receive credit.

## Compressed response bodies

Fetch Data records contain decoded application bytes. `Content-Encoding` and `Content-Length` retain the server's wire metadata, as with browser Fetch. `FetchHead` does not emit `bodyEncoding`. A consumer must not decode again from `Content-Encoding`.

Only virtual HTTP bodies need content decoding. External `NetFetch` bodies are already decoded and pass through unchanged, even when their headers still name an encoding.

Virtual decoding uses incremental platform `DecompressionStream` instances, with Fetch acknowledgement backpressure and cancellation propagated through each decoder. Gzip, x-gzip, deflate, br and zstd are recognized. Stacked encodings are decoded in reverse order. Identity is a pass-through. Brotli and zstd require support from the embedding platform; unavailable codecs and unknown encodings fail the body with `TypeError` after the response head. Malformed or truncated compressed input also fails the body instead of ending successfully. HEAD, 204 and 304 responses have no compressed body to decode.

## Where the state lives

`runtime.network()` loads its implementation on first use. The namespace owns virtual ports, listeners, connected pairs and quotas. Each connected socket owns its queued bytes, credit and half-close state, and each bound UDP socket owns its datagram records. The helper owns rings, fetch, HTTP, preview callbacks and cleanup order. Outbound streams bypass the namespace and go through the page's connector. See [ADR 005](adr/005-typescript-loopback-network.md).

## Virtual network capacity

Runtime virtual TCP, pathname and abstract sockets share 512 endpoint records. A pair takes two, which remain charged until both halves close, and each bound UDP socket takes one. The runtime's DNS service holds one, so at most 255 pairs are live at once. Stream pairs and datagram sockets exhaust one budget; the next bind returns `ENOBUFS`. A UDP receive queue holds at most 256 records. TCP can exhaust the shared budget before any pathname connection exists; pathname/abstract sockets also retain their 128-pair cap. There are at most 1,024 virtual TCP listeners, and DNS is one of them, which leaves 1,023. Each direction holds at most 1 MiB of unconsumed bytes.

Memory for queued bytes is allocated as they are written and released as they are read. Quota refusal leaves existing traffic healthy, and closing resources restores admission.

If the page has no memory for a write, the call returns the bytes accepted so far, or fails with `ENOBUFS` when none were. The connection stays open and the program can try again. A datagram the page has no memory for is dropped whole, as when the receive queue is full. Linux would make a TCP writer wait for memory; a page gets no signal when memory becomes free, so Waffle returns instead. These figures do not measure physical memory.
