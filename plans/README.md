# Open plans

## Processes and I/O

- [Browser runtime](browser-runtime.md) covers pipe recovery and exec admission.
- [Continuation cancellation](continuation-subtree-cancellation.md) covers descendant processes.
- [Endpoint slots](endpoint-slot-followups.md) tracks descriptor transfer and relay costs.
- [FIFO inheritance](fifo-ends-across-processes.md) tracks Bash and mkfifo checks.
- [Procfs](procfs-linux-gaps.md) tracks Linux process tools.
- [Signal sender and queueing](signal-sender-and-queueing.md) covers who sent a `kill` and queued real-time signals.
- [Thread stacks](thread-stacks.md) covers overflow detection and the default stack size.
- [Thread workers](thread-worker-prewarm.md) tracks kill latency with busy siblings.
- [Shared memory](reservation-defaults-later.md) covers group and pipe capacity measurements.

## Hosts and qualification

- [Browser workarounds](browser-workarounds.md) records reproductions and removal checks.
- [CI failures](ci-flakes.md) lists unresolved intermittent failures.
- [GPU qualification](gpu-qualification.md) covers hardware, saturation, throughput and release.
- [Node host](node-host.md) tracks host filesystem support.
- [Wafflify](wafflify-wasm.md) tracks WebKit memory and traps.

## Programs and integrations

- [Library adoption](library-adoption.md)
- [Live shell on the site](site-live-shell.md)
- [Large media commands](media-large-commands.md): read before connecting `audio` and `media` to the kernel again.
- [Sound chunks held in the media service](media-sound-queue.md) would replace the large limit on decoded sound.
- [UDP over WebTransport](udp-over-webtransport.md)
- [Named semaphores in CPython](named-semaphores-cpython.md)
- [wgpu backend](wgpu-backend.md)
