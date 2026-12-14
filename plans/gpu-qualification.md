# GPU bridge qualification

## G0.3 Hardware

Run the compiled triangle in Chrome, Firefox and Safari on macOS and in Safari on a
physical iPhone. Record versions, adapters and any software-only CI coverage separately.
Desktop Safari passed a subset. The simulator returned no Worker adapter.

- Verify Worker WebGPU, standalone OffscreenCanvas, shared-buffer uploads and readback,
  atomic wake latency, 1080p and 4K bitmap transfer, compositor latency and last-frame
  retention after termination. Check pixels and resource release.
- Measure physical GPU memory, startup cost of another Worker with its own device and
  the iOS device limit. Compare light-guest frame times while a peer replays 20,000 to
  50,000 draws with and without per-task caps. Record replay cost per draw. Revisit
  scheduling and Worker isolation if the light guest stalls.

## G3 Backpressure

The compiled C control fills 64 unread payload slots with 512 bytes. Result 65 exhausts
payload credit while the reply ring still has room. Exercise two independent limits next.

- Saturate pending tokens while keeping payload and reply space available. Check bounded
  admission and late promise settlement after closure.
- Fill the reply ring without exhausting tokens or payloads. Verify that committed replies
  survive pressure, the reader observes the terminal state and resources return on close.

## G4 Throughput and ring sizing

Replay a captured Horizon-sized stream with thousands of draws and megabytes of uploads.
Measure frame time, upload throughput, copy cost and ring occupancy per engine. Use the
results to set frame targets and ring sizes. Consider direct guest-memory reads only if
copying dominates.

## G5 Release

After G0.3 and G3, publish the qualified browser matrix, host ABI, architecture, status
and troubleshooting steps for missing WebGPU. Check release claims against hardware results.
