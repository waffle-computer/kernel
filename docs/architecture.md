# Kernel architecture

The page owns the runtime and its service lifetimes. Guest adapters receive
descriptors, ports and shared control buffers for one launch. The
[ownership map](architecture/owners.md) lists which modules can import each
implementation. The [host ABI](host-abi.md#import-index) lists guest calls.

## From the page to the kernel

| Owner               | State and work                                                         | Entry in `packages/waffle/`                         |
| ------------------- | ---------------------------------------------------------------------- | --------------------------------------------------- |
| Page                | Startup, runtime views, service loading and disposal                   | `runtime.ts`, `index.ts`                            |
| Filesystem kernel   | Mounts, inodes, descriptor bindings, locks, watches and guest requests | `browser/fs-worker.ts`, `vfs/kernel/`               |
| OPFS I/O            | Synchronous access handles and workspace I/O                           | `vfs/diskfs/opfs-io-host.ts`                        |
| Process owner       | PID reservations, groups, sessions, signals, waits and terminal state  | `browser/process-owner-worker.ts`, `proc/owner/`    |
| Page broker         | Launch, teardown and worker observations                               | `browser/process-broker.ts`                         |
| Preview 1 guest     | Wasm execution, ABI adapters and interrupt checks                      | `browser/preview1-worker.ts`, `core/`               |
| Notification worker | Readiness wakeups for blocked guests                                   | `browser/notification-worker.ts`                    |
| Network namespace   | Virtual sockets, DNS and optional egress                               | `browser/net/namespace.ts`                          |
| Display service     | Shared-memory presentation and WebGPU replay                           | `browser/display/service-worker.ts`, `browser/gpu/` |

[Manual builds](guides/bundlers.md) must emit the worker entries used by the app.
[Node](getting-started.md#run-on-node) supplies factories through `nodeWorkers()`.
The browser keys are `fs`, `processOwner`, `preview1`, `notification` and
`display`. A custom `fs` factory needs `opfsIo` for persistent storage.
Browser and Bun consumers use source exports. Node resolves the prepared JavaScript.

## Open a filesystem

`SharedFilesystem` connects the page to the kernel. The default root has
temporary mounts at `/tmp`, `/run` and `/dev/shm` plus `/proc` and `/dev`.
Each guest filesystem connection has a 68 KiB shared buffer with a 4 KiB
control area and a 64 KiB payload. Larger operations transfer in chunks.
An OPFS root adds an I/O worker and an exclusive workspace lease.
See [filesystem requests](vfs.md) and [workspace lifetime](storage.md).

## Start and collect processes

A filesystem-only client need not load the process implementation. The first
spawn or explicit `runtime.processes()` loads it. A reserved PID can exist
before the worker starts. The broker connects the guest to the filesystem,
process owner and notification service. A failed admission produces a
[start failure](processes.md), distinct from an exit after entry.

The adapter routes child waits through `runtime_proc.waitid`. The process
owner serializes collection. [Observation](process-observation.md) reads
outcomes without consuming a wait. Logical exit revokes authority before
physical cleanup releases [memory reservations](shared-memory.md).
Keep the page's service objects out of guest callbacks. See
[private authority](private-authority.md).

## Load optional services

- `runtime.network()` starts a runtime-local namespace.
  [Unix sockets](unix-sockets.md) stay local. [Preview](preview.md) routes
  browser requests to a virtual listener.
- `runtime.display()` starts the display service. A surface can present shared
  pixels through WebGL2 or Canvas 2D. The WebGPU bridge uses per-surface credit and tickets
  to control outstanding presents. [Presentation](host-abi.md#webgpu-presentation)
  describes the guest protocol.
- [Memory groups](memory-groups.md) share one linear memory across participating
  programs. [Dynamic linking](linking.md) resolves explicit libraries. Neither
  mechanism grants another runtime owner.

## GPU service reader lifetime

Each activated display service owns one fresh 64-byte counted admission allocation. The page
installs it before sending any open. A command reader admits the complete physical ring read,
including padding, exceptions and tail stores. Scheduler visits and later native callbacks enter
again. No admitted section spans a promise or task.

Service failure closes that exact service's reader admission synchronously. The page selects
original transport terminals, joins all admitted sections, then settles those same controls
again before requesting termination. `Worker.terminate()` is a separate cleanup request.
An abandoned admitted section leaves retirement pending. A failed join or stop keeps the Runtime,
allocator and singleton guard owned. Replacement GPU activation waits for successful old-service
bookkeeping and uses new grants and surfaces.

Healthy Runtime suspension instead closes new display admission synchronously and revokes every
grant through normal cooperative cleanup. It awaits their actual acknowledgements before closing
and joining the service reader allocation and requesting termination. A missing acknowledgement
leaves shutdown pending, without a timeout or termination shortcut.

Normal grant revocation keeps peer admission open. Its irreversible local lease rejects new
frames immediately. The service queues cleanup after all active callback frames return, then
queues a separate acknowledgement. A reentrant native map fill may finish its admitted copy before
that boundary. Neither reentry nor a microtask acknowledges retirement inline. Cleanup errors
remain retained.

Visible canvases belong to the service surface lifetime, not the carrying grant. The page sends
an ordered private ID registration before the first canvas transfer, without activating a service
when a surface is merely created. A retired grant may deliver that registered canvas under service
admission, but cannot inspect or reopen its old command controls. Surface disposal invalidates the
identity immediately and retains any in-flight attachment until its returned native context is
cleaned up. Pending and visible entries share the existing bounded owner; no disposed-ID history
or new shared allocation supplies authority. Cleanup failures retain their actual resources.

Reader quiescence does not prove that aliases or native memory have been reclaimed. Before
transferring a graphics-bearing launch, the broker binds its exact ticket to the original grant.
The ticket retains all that launch's control allocation charges conservatively. The original
allocation receipt is the sole charging route; receiving a different clone in an open adds no
charge. An allocation-only listener captures the old ticket independently of child/root maps and
ordinary message handlers, and survives Runtime disposal. The default unbounded path keeps each
original receipt holder as non-refundable debt. The bounded path retains its existing aggregate
consumed debt. Page-created original controls and known service exposures stay rooted through page
destruction. No guest connection contains the fence, ticket, retention token or join proof.

## Registration leases

`Runtime.registerAdapter(name, launcher)` and `Runtime.registerProgram(name, definition)`
capture the exact launcher registration with each program. A later registration under the
same adapter name does not replace a resolved or running program's launcher.

`Runtime.registerHostAdapter(name, launcher)` is a trusted owner's promise that its own
image runs host work only. Register a program with that adapter to make it eligible as
the target of a sole-member shared caller's [exec](host-abi.md#process-image-replacement). Its borrowed
`HostProcessService` omits `takeWorker`; image admission also rejects its own `launchWorker`
and group requests, including the typed-thread path. Ordinary phase children remain
available. The runtime cannot prevent arbitrary global host JavaScript from bypassing its
own ownership promise. Do not give this registration capability or process context to guests.

`Runtime.registerAdapter(name, launcher)` and `Runtime.registerProgram(name, definition)`
return unregister functions. Call the function to remove that exact registration; repeated
calls and calls after `Runtime.dispose()` do nothing. Active duplicate names still reject:
release a registration before replacing it. An old lease never removes its replacement,
even when the same launcher function is registered again. Removing a program prevents future
lookups; removing an adapter prevents new programs from registering through that name. Neither operation
stops running processes or changes a launcher already accepted for an in-flight process.
Registration and removal do not activate the process service or load program sources.
