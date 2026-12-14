# Local service transfers

Approved. A listener owns opaque transfer IDs. Today it can forward a received
end or read a file range. The rectangle reader already pins live shared mappings,
but only accepts a path or a process descriptor. The pipe relay already reserves
kernel-owned ends independently of a sender's process.

## Threat Model & Non-Goals

The page and its private service ports are trusted. Guests control descriptors,
grants, byte streams and timing. A listener must reject another listener's ID,
a stale ID, a wrong direction or a missing grant. Never export a ring or a
producer heap. Preserve short I/O, close and cancellation across sender exit.
Selection policy, MIME checks, aggregate transfer limits and focus belong to
the host. No guest ABI, filesystem path recovery or new pipe implementation.

## Prior art

Linux (007722b, fs/pipe.c, anon_pipe_read and pipe_release) drains committed
data before EOF and wakes peers on last close. gVisor (c872f43,
pkg/sentry/kernel/pipe/pipe.go) separates reader and writer counts from
waiter registration. Keep those semantics through Waffle's existing pipe
controller and held rings. Web Streams and MessageChannel cannot install
kernel descriptors or share guest backpressure. AbortSignal and the existing
atomic wake word suffice for asynchronous waits.

## Ownership and delivery

1. Group socket requests in their existing owners. Validate both grants in
   SocketTransfers and duplicate the open file into the one read handle table.
   A listener tracks retained reads separately from transfers. The private
   rectangle port continues to copy only requested rows.
2. Create anonymous pipes lazily with the page broker and page ledger. Only
   the kernel reserves slots for these pipes, so they require no guest root
   or process revocation registry. Keep the page charge through the last relay
   unmap or proven kernel stop. Received guest rings keep their source registry.
   Use bounded, single-progress requests and cancel a parked operation by
   identity. Listener shutdown joins admissions and closes each reference.
3. Exercise both directions, forwarding, rejection, cancellation, live stores,
   sender exit and teardown in the running runtime. Repeat changed tests three
   times. Run package preparation, quality, scorecard, full tests and compare
   gzip sizes to main. No changes to the ring algorithms or rectangle copy loop.
