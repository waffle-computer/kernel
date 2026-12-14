# Unix stream descriptor passing

Approved. The existing page router claims sockets and the loopback transport synchronously
credits bytes to a peer queue. Only the filesystem worker owns descriptor slots and grants.
Keep the byte path intact. Use the spare socket header for descriptor identities and the
existing authenticated filesystem bridge for all ownership changes.

## Threat model & non-goals

Guest numbers, memory, lengths and schedules are untrusted. Authenticate the context and
incarnation and restrict transfers to regular files and pipe ends. Never expose guest memory
or kernel tokens through a host handle. Reserve at most 253 descriptors per send, 1,024 per
sender and 4,096 per runtime, including pending retains. The page and kernel workers and
the service are trusted. Exclude cyclic socket graphs, datagram rights, arbitrary device
delegation, Wayland policy and recovery after loss of the filesystem worker.

## Prior art

[Linux af_unix.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/net/unix/af_unix.c)
attaches rights to the first write and duplicates them for peeks.
[gVisor queue.go](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/socket/unix/transport/queue.go)
transfers ownership on enqueue. Browser MessagePorts can carry service requests but cannot
retain a Waffle open description or install a process slot. Use the kernel pipe relay for
independent reservations while queued and after delivery.

## Ownership and cutover

The router records a retained batch at the receiving stream offset on positive progress.
A reader reserves the prefix until the kernel decides installation. A transaction identifies
that decision through reply loss. On success the router advances the stream once, except
for peeks. Close defers disposal of a reserved prefix. The worker adopts exact incarnations
before publishing output. Plain reads, truncation and teardown release unused references.
The directory lease pins the listener parent and versioned unlink protects replacements.
Only scoped handles cross the trusted service boundary. Capture peer credentials when
pairing endpoints. The existing socket lane, table and scope registry stay authoritative.

## PR and verification

Ship the kernel transaction, lane imports, local listener and Rust declarations together.
The matching C sysroot lands separately. Exercise both directions, races, EOF, descriptor
pressure, stale grants, credentials, signal delivery and directory replacement. Run the
package checks and compare size and ordinary stream traffic against main. Measure mixed
window frame and input progress during compositor integration.
