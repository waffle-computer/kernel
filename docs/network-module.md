# Network module ABI

`@waffle-os/runtime/network` exposes `loadNetworkModule(url?)`. The default URL is `network.wasm` beside the loader. Loading compiles bytes. `create(io?)` creates an independent owner; the default OS import returns `Unsupported`. `dispose()` is terminal and idempotent for that owner.

The runtime uses the lazy translated form instead. The public loader and native OS adapter retain their real `WebAssembly.Memory` contract. Both forms run the same virtual commands and share the [virtual resource policy](adr/005-lazy-rust-wasm-network.md#virtual-resource-policy-and-failure).

`net_usage(kind)` reports endpoint records (0), TCP listener records (1), issued chunks (2), or free chunks (3). Counts are internal diagnostics, not memory measurements. Unknown kinds return InvalidInput.

## Memory and calls

The module exports unshared memory, `tcp_buffer()` and `tcp_capacity()`. The scratch buffer holds 64 KiB. Callers copy input before an operation and copy output before another operation. The host import must not retain pointers, call module exports reentrantly, or use memory after returning. The fixed scratch ABI takes lengths but no caller-selected pointers, so it needs no public allocate/free pair. Invalid or oversized lengths fail before changing state. Native import pointers and lengths are checked against the supplied memory; address operations require exactly 32 bytes. Memory growth can replace its buffer. The loader refreshes views on each call and returns owned output copies.

All tokens are positive `u32` values below `i32::MAX`. Zero is not a socket. Tokens belong to one instance and must not cross namespaces. Native adapters issue monotonically increasing tokens and do not reuse closed tokens. The module quarantines every issued native token until the instance is destroyed, including after raw `tcp_dispose()`. A reused token fails with `InvalidInput`; a duplicate active token does not close the live resource. The quarantine costs one set entry per issued native token. Delayed readiness for a closed token makes no host call.

Results are nonnegative byte counts or tokens, or a negative error kind. Errors are `-1 WouldBlock`, `-2 InvalidInput`, `-3 AddrInUse`, `-4 AddrNotAvailable`, `-5 ConnectionRefused`, `-6 BrokenPipe`, `-7 NotConnected`, `-8 PermissionDenied`, `-9 TimedOut`, `-10 Unsupported`, `-11 ConnectionReset`, `-12 ConnectionAborted`, `-13 Other`, `-14 HostUnreachable`, `-15 NetworkUnreachable`, `-16 NetworkDown`, and `-17 QuotaExceeded`. They are transport classifications, not Bun JSON or OS error strings. The calling operation and input address supply syscall and target context.

Addresses occupy 32 bytes. Little-endian `u32` fields hold family at offset 0 and port at offset 4. Network-order IP octets start at offset 8. IPv6 uses all 16 octets, flowinfo at offset 24, and scope ID at offset 28. IPv4 uses four octets and zeroes the remaining fields.

## Native operations

`tcp_listen_default(port)` explicitly requests IPv6-any, dual-stack, with IPv4 fallback for unavailable IPv6. It does not select a browser or Bun default. `tcp_listen()` and `tcp_connect()` read a binary address from scratch. `tcp_accept(listener)` returns a new stream token. `tcp_local_addr(id)` and `tcp_peer_addr(id)` write an address to scratch and return `32`, the number of bytes written; read those results through the loader's public `read(name, id, 32)` method. The `address()` helper remains reserved for browser virtual-network metadata.

`tcp_read(id, length)` copies available bytes into scratch. `tcp_write(id, length)` accepts a prefix from scratch into a bounded queue. Neither count is a complete message. `tcp_shutdown(id)` schedules write shutdown after queued data drains. `tcp_close(id)` releases immediately. `tcp_dispose()` releases all resources.

`tcp_interests(id)` returns the needed OS readiness bits, readable 1 and writable 2. Failed streams return terminal bit 4 and need no wait. Drained write queues stop requesting writable readiness, so idle sockets do not busy-loop. `tcp_poll(id)` advances one bounded nonblocking turn. The native event loop waits for read, write, connect, accept, or terminal readiness outside WASM, then invokes the appropriate export. The reference Unix host has `wait_ready(id, interests, timeout)`, with readable bit 1, writable bit 2, and terminal bit 4. It does not spin a WASM thread or require a no-op waker. Consumers must continue driving queued writes even after a successful write call.

The sole import is `waffle_tcp_host.io(operation, token, pointer, length) -> i32`. `network/src/abi.rs` defines operation numbers. `NativeHost.dispatch` validates spans before performing OS operations. Its `socket2` sockets are nonblocking, and IPv6-any explicitly disables `IPV6_V6ONLY`.

Native outgoing and accepted connections enable TCP_NODELAY. Unix listeners use SO_REUSEADDR so a released listener can be rebound while accepted streams remain alive.

## Browser virtual commands

`net_listen(kind, port)` reserves a virtual port. Kind 4 means IPv4 loopback, 40 IPv4-any, 6 IPv6 loopback, and 60 IPv6-any. `net_connect(kind, port)` creates paired endpoint tokens; `net_peer(id)` finds the other endpoint. Other kinds are unsupported. Rust rejects real interfaces.

`net_pair()` creates an addressless connected pair for pathname sockets and returns the dialing token; it uses no port, and `net_address` on either token is unsupported.

`net_write`, `net_take`, `net_consumed`, `net_writable`, `net_ended`, `net_shutdown`, `net_close`, `net_address`, and `net_unlisten` support the existing helper callbacks. Taking bytes for ring publication does not release credit. Guest consumption releases credit and generates the existing writable event. Each direction permits 1 MiB outstanding. Closed tokens ignore late credit receipts. Accepted sockets survive listener removal.

The native write queue uses a 1 MiB high-water mark and 64 KiB minimum acceptance when any room remains. Read queues stop at 1 MiB. Browser virtual credit remains strictly 1 MiB to preserve its existing contract.

### Virtual UDP

The UDP exports use the same scratch buffer as the stream operations.
Copy the source address before reading a payload.

| Export | Effect |
| --- | --- |
| `net_udp_bind(kind, port)` | Bind a virtual address and return a record ID. |
| `net_udp_receiver(port)` | Find the record bound to a port. |
| `net_udp_local(id)` | Write the bound address to scratch and return zero. |
| `net_udp_limit(id, bytes)` | Set the receive queue byte limit. |
| `net_udp_send(to, family, port, a, b, c, d, length)` | Queue the scratch prefix with the source address in big-endian words. IPv4 uses only `a`. Return 0 for a drop, 1 for a queued record or 2 when it was the first record. |
| `net_udp_head(id)` | Write the oldest source address to scratch and return the payload length. |
| `net_udp_take(id, length, consume)` | Copy up to `length` bytes to scratch. Nonzero `consume` removes the datagram. |
| `net_udp_close(id)` | Release the socket and its queued records. |

## Native multi-socket driving and graceful close

On Unix, `native::Readiness::new()` returns an actor-owned readiness endpoint and a cloneable `ControlWake`. `NativeHost::wait_many(&[(token, interests)], &mut readiness, timeout)` waits on all selected sockets and the control endpoint in one `poll`. `Ready.sockets` carries token/readiness-bit pairs. `Ready.control` reports a consumed control wake. `None` waits without a deadline. A finite timeout is the caller's deadline, not a polling interval. A wake sent before the wait stays pending. Multiple wakes can coalesce.

One native actor owns the module store and `NativeHost`, including while it waits. Other threads send commands through the consumer's queue and then call `ControlWake::wake()`. They do not lock or call the store. After control wake, the actor consumes commands, recomputes module interests, and waits again. Fetch, process, cancellation, and disposal commands use that same wake. No Waffle engine thread or production Wasmtime dependency is required.

The following exports add graceful retirement without changing immediate `tcp_close`:

| Export                      | Result                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tcp_close_graceful(token)` | Stop further writes, discard buffered and future input, drain already admitted output, then send FIN. A pending connect continues on writable readiness.                                    |
| `tcp_close_status(token)`   | Bit 1 means the output queue drained and write shutdown succeeded. Bit 2 means graceful discard reached peer EOF. A negative result is a sticky transport failure, not successful flushing. |
| `tcp_next(after)`           | Return the next live native transport token greater than `after`, or zero. This includes private draining streams accepted while retiring a listener.                                       |

Status 1 lets a consumer's exit waiter observe writer completion without waiting for the peer to close its write side. Status 3 means both directions finished. At status 3, call `tcp_close` to release the transport token and socket. Failed tokens also require immediate close after the consumer records the failure. Completed streams request no OS readiness. The token quarantine still rejects stale notifications after removal.

Graceful listener retirement accepts queued peers until the nonblocking accept reports WouldBlock, starts their graceful drains, and releases the listener before returning. Already accepted streams survive. Enumerate the private drains through `tcp_next`; they do not need public guest handles. Immediate listener close retains its EOF-or-reset contract.

The consumer owns the drain deadline and expiry action. To retain bun-wasm's previous policy, keep discard reads alive for up to five seconds after close, and let normal exit wait up to its existing two-second writer deadline. Those are consumer choices, not clocks or timers inside WASM. At expiry, `tcp_close` releases the resource even if the peer never sends EOF. Graceful retirement clears receive high-water backpressure, so unread peer input cannot fill a dead guest's receive queue and prevent draining.

A consumer event loop enumerates native tokens, obtains fresh `tcp_interests`, handles terminal bit 4 without waiting, and passes only read/write interests to `wait_many`. Listener readiness calls `tcp_accept`; stream readiness calls `tcp_poll`. Continue driving writable readiness after successful `tcp_write`, even if the guest never writes again. Notify the consumer after progress and publish terminal observations once before retiring their registrations. Do not wait on buffered bytes, hold a store mutex during OS waits, or keep writable interest after a queue drains.

Disposal sends a stop command and control wake, joins the module actor, and calls `tcp_dispose` before dropping the store. Waffle retains no readiness thread, background socket task, pointer, or engine callback. The compiled-module fixture in `network/tests/module.rs` demonstrates this ownership with two connections, forced two-byte host I/O, writer completion, strict EOF, listener reuse, and joined cancellation. Browser owners still use only virtual commands with an unsupported OS import.

## Virtual network allocation

The runtime's Rust virtual namespace runs as a private, nonshared ArrayBuffer factory. Its only OS import returns Unsupported. Native `tcp_*` commands are outside this allocation inventory.

### Fixed allocation inventory

Initialization reserves 512 endpoint records, 512 datagram records, 512 sorted UDP port entries, 1,024 sorted TCP listeners, 136 slab pointers, 8,704 free-chunk indices and a 64 KiB scratch buffer. Ephemeral client ports use an inline bitset. Endpoint queues hold 17 chunk indices inline: a 1 MiB queue starting inside a 64 KiB chunk needs at most 17 chunks. Error kinds and binary addresses allocate no strings. Stream endpoints and datagram sockets share the 512-record quota. A datagram queue is a byte queue of the same chunks: each record is a 24-byte header plus its payload, and a send reserves its chunks before copying, so a refused datagram leaves the queue and pool unchanged. Metadata insertion/removal, credit, take, close and chunk return stay within those fixed capacities.

After initialization, `Pool::grow` is the sole virtual allocation site. It requests exactly 4 MiB with `Vec::try_reserve_exact`, fills that capacity, converts it to a boxed slice and retains it until owner release. No slabs are freed or differently sized allocations interleaved. Reuse changes no allocator state. The public Wasm virtual commands share this policy; native OS Tcp does not.

### Conditional allocator bound

The pinned Rust 1.98.1 [wasm allocator](https://github.com/rust-lang/rust/blob/1.98.1/library/std/src/sys/alloc/wasm.rs) routes System allocation to dlmalloc. The target grows linear memory in 64 KiB pages. This identifies the allocator; Rust does not guarantee a 65-page growth bound for a 4 MiB reservation.

For this toolchain, [RawVec::grow_exact](https://github.com/rust-lang/rust/blob/1.98.1/library/alloc/src/raw_vec/mod.rs) requests the exact element capacity. [Vec::into_boxed_slice](https://github.com/rust-lang/rust/blob/1.98.1/library/alloc/src/vec/mod.rs) calls shrink_to_fit, which skips shrinking when length equals capacity. The producer's exact artifact, including allocator metadata and page rounding, must still establish the resulting growth. A general Vec or allocator replacement cannot inherit this bound from the type signature.

Every cold production build executes all 136 slab acquisitions on the exact Wasm bytes. The trace fills all 512 records with 128 stream pairs and 256 datagram sockets. Every stream queue starts 1,000 bytes into a chunk, every datagram queue starts at a 1,000-byte record, and all 512 queues reach 1 MiB simultaneously. The trace includes zero-growth acquisitions, checks every increment against 65 pages, checks the final length below 16,384 pages, drains every byte intact and reuses all records/chunks without growth. Canonical regressions run the same trace on both forms. Whole-buffer copying during translated growth also temporarily retains old and new buffers; this is not a physical-memory bound.

`network.growth.json` binds that complete trace to the Wasm SHA-256 and producer input hash. Verification rejects missing, invalid or mismatched traces before preparing Node output. The hash includes Rust sources, Cargo metadata/lock, rust-toolchain, producer, translator code/pin/lock and growth verifier. Changing them requires regeneration and the complete bound check. If any increment exceeds 65 pages, production fails until the allocation premise and envelope are re-established.

Before a new slab, Rust requires current pages plus 65 to fit within 16,384 pages (1 GiB). This is an operational envelope under the established premise, separate from wasm2js's signed-length problem at 32,768 pages (2 GiB). Unmeasured spare space does not prove safety if that premise changes. Catchable host allocation failure below the quota still requires terminal owner retirement. The tests establish neither physical memory use nor iPhone/framework acceptance.
