# GPU presentation and command eligibility

Approved. The display worker already owns canvas transfer, bitmap installation, pixel accounting and the page clock. Replay currently suspends a whole command stream on an empty surface. The command launcher has no graphics policy, and exec can reserve a worker before the launcher sees the final options.

## Ownership and data

Keep one display service and one replay scheduler. Replace suspended surface calls with completed status records. End a visit on present and queue another task. Each binding owns a single frame slot. Publication needs a staged bitmap, authorization and a page tick. Direct frames start authorized. For desktop frames the page authorizes a ticket on a live image's binding and resize generation. Reconfigure and removal invalidate outstanding work. The display worker charges staged pixels and consumes or closes each bitmap once.

Give a command a page-only session. Bind its identity to the actual command root and individual host spawn so concurrent PTY commands cannot borrow each other's policy. The process record preserves eligibility across exec and child creation. Only a single-threaded Preview 1 GPU importer gets a private port and launch retention. The first valid open admits one primary through the existing display owner. Exit, committed exec and session loss revoke the endpoint. Keep physical cleanup on the existing reader and allocation fences.

## Threat model & non-goals

Trust page code and the dedicated workers. Treat guest commands, IDs, interleavings and resource demands as untrusted. Bound connections and bindings, reject stale generations and keep image authority off inherited descriptors. A client can withhold its own commit. Exclude hostile same-origin script, thread sharing, browser scanout guarantees, compositor protocols and SDK callbacks.

## Prior art

Weston libweston/compositor.c at 98bca6c separates pending state from surface commit. Use that division with browser ImageBitmap ownership and the existing page clock. Linux fs/exec.c at 007722b and FreeBSD sys/kern/kern_exec.c at 79ece16 retire close-on-exec resources on replacement. Waffle uses image revocation hooks and preserves only the command policy. Native compositors cannot own browser canvases. MessageChannel, WebGPU and the existing stream generator supply the transport, copy and wire layout.

## Delivery and gates

Land stream and scheduling, display bindings and publication, then command admission together. Check generated outputs, mixed compute and readback progress, cancellation in both commit orders, connection limits, PTY descendants, exec and retirement. Repeat focused tests, compare bundle sizes and complexity, run the package gates and exercise compiled browser fixtures where available. Retain the GPU copy path and check fairness with the existing workload.
