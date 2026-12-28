# Shared-memory reservations

Every page runtime records its shared backing in one page-wide reservation ledger. The default policy records each holder without enforcing a page-wide budget. Individual allocations remain subject to runtime and browser limits. Startup does not probe, read `navigator`, create a measurement Worker or await classification.

```ts
import { createRuntime } from "@waffle-os/runtime"

const runtime = createRuntime()
```

## Size for Safari

Safari, especially on iOS, reserves the whole `maxByteLength` of a growable `SharedArrayBuffer` and the whole maximum of a shared WebAssembly memory when it is constructed. A zero initial length is not zero cost. So do not create growable backing ahead of the data it will hold, and count the full declared maximum against the iPhone reservation budget, never `byteLength` or the initial pages. This is a budgeting rule for new code, not an explanation of any particular past failure.

On WebKit a terminated Worker still parked in an untimed native wait can keep shared backing reserved. [Memory groups](memory-groups.md#lifetime-and-physical-stop) describes the provider futex teardown boundary and its limits.

The filesystem follows it and has no growable shared backing. Each guest process or thread talks to the VFS kernel worker through one fixed 69,632-byte lane: 4 KiB of control words and a 64 KiB payload area. A filesystem's admitted guest-lane capacity is derived from its fixed `VfsEventNotify` table (4 bytes per lane; 512 lanes by default, up to a hard ceiling of 1,024). File data stays in the kernel worker's own memory or in browser storage.

A non-threaded `wasm32-wasip1` program may opt into one bounded shared `env.memory`; threaded images always import one, and the threaded SDK links a 32 MiB maximum by default. The size a program begins with decides how large its memory may become:

- A program that begins with at most 256 MiB (4,096 pages) may have 256 MiB, whatever it declares. All these programs use the same kind of memory, so the next one can take over the memory of one that has ended. Stock toolchains declare 1 GiB or 4 GiB maxima that most programs never use, and Safari reserves the whole maximum.
- A program that begins with more may have the maximum it declares, up to 3.75 GiB (61,440 pages). A program that needs a large heap says so with its initial size. The top 256 MiB of the wasm32 address space is never live guest memory.
- A program that begins with more than 3.75 GiB does not start.

When the page's budget or the browser has no room for the declared maximum of a large program, the program gets its initial size as its maximum and cannot grow. The page's console says so. When there is no room for the initial size either, the program does not start, and other programs go on. A start by the page fails with `ENOMEM`. So do `exec` and `posix_spawn` when the page's budget is the reason, or when all 32 shared memories that a runtime can have are in use. A refused program never begins, and a shell goes on. Whether the browser has the memory can be known only after `exec` has given up the old program, and then the process ends with `SIGKILL`. On a full page, `exec` can also end with `SIGKILL` if another program takes the last available memory after the old program releases it and before the new one starts.

No engine reliably gives a shared memory back while the page lives, so the runtime keeps each one for a later program. A memory of a large program goes only to other large programs, because a small one would have to clear gigabytes first. All shared memories together may use 4 GiB, so a page in which a program has filled 3.75 GiB has 256 MiB left for new ones until it is reloaded.

A child of `fork` begins in the memory of its parent. As soon as it waits, or computes for longer than a moment, each of them needs a memory. So `fork` in a program with threads keeps a second one before it answers. It fails with `ENOMEM` when the page's budget or the 4 GiB have no room for that, or when all 32 shared memories are in use. That is also so for a child that would have called `exec` at once. Nobody else can take what is kept. It is free again when the child calls `exec` or ends before its parent needed it. `posix_spawn` keeps nothing for the parent, so a program can still start another one with it. `vfork` doesn't help here, because in a program with threads it is the C library's `fork`.

`verifyWasiGuest` applies the same rule at build time, so a program that would get less than the maximum it declares fails its build. A build tool that sizes its own programs imports `admittedMaximumPages`, `THREAD_DEFAULT_MEMORY_PAGES` and `SHARED_MEMORY_MAX_PAGES` from `@waffle-os/runtime/tooling`. `admittedMaximumPages` takes and returns 64 KiB Wasm pages, while `PROGRAM_MAX_MEMORY_BYTES` from the same entry is in bytes. A program that begins with more than 256 MiB has to be prepared with tools from a release that has this rule.

The full maximum counts against the page's budget before the memory is made, and in WebKit 64 pages more. When such a guest attaches a writable `MAP_SHARED` extent on a tmpfs or memfd file, `waffle-fs` maps the guest's existing `WebAssembly.Memory` as a tracked `SharedGuestMapper` rather than allocating a second shared buffer, and reserves the mapped length against the tmpfs budget so copy-out on detach, `exec`, exit or crash cannot fail with `ENOSPC`. Copy-on-grow charges old and new copy-out ranges concurrently before switching authority. The `SharedGuestBacking` retires only once both physical Worker stops and `waffle-fs`'s detach receipt are proven; an unproven stop or unproven kernel detach keeps the backing charged as debt.

## Views over growable buffers

Give every typed array and `DataView` over a growable buffer an explicit length (the one exception is below), and make a new one when it has to reach further. A view made without a length follows the buffer's length, and JavaScriptCore, the engine of Safari and Bun, handles such a view unsafely: its optimizing compiler, on its own thread, changes the buffer's reference count without a lock. The count can end up too low, and the engine then frees a buffer that is still in use. In Bun 1.4.4 this crashed the whole process after thousands of system calls.

| Buffer                                                   | Safe view in JavaScriptCore                          |
| -------------------------------------------------------- | ---------------------------------------------------- |
| Fixed length, shared or private                          | Any                                                  |
| Growable and shared                                      | With an explicit length                              |
| Private `WebAssembly.Memory` after `toResizableBuffer()` | None: a view with an explicit length crashes as well |

For guest memory, call `bytes()`, `view()` or `range()` of `memoryViews(memory)` in `packages/waffle/core/memory-views.ts` at each use, and do not keep what they return across a guest callback or a wait:

- For a shared memory, `memoryViews` keeps one growable buffer for the memory's whole life. The buffer's `byteLength` is current as soon as any thread has grown the memory, so each call compares that length with the kept view's. An address in a page that another thread just added is always in reach.
- A private memory also keeps one resizable buffer, except in Bun. Its views follow the buffer's length, so growth needs no new view. No other view over a growable buffer does that: an explicit length is no safer for a private memory, and would only add a check for growth to each use. An embedder must not switch such a memory back to fixed length, because that detaches the buffer under the views. Chromium and Firefox refuse to make a memory without a maximum resizable, so that one keeps its fixed-length buffer.
- In Bun a private memory keeps its fixed-length buffer. Growth detaches it, which empties the kept view, and the next call takes the new `memory.buffer`.

None of them adds backing: every buffer and view is over the memory's own pages.

`memory.buffer` itself is less steady than the buffer `memoryViews` keeps. In Bun it can become a different buffer, of fixed length, once another thread has grown a shared memory, even though `memoryViews` had made the memory growable. Two reads of it can therefore give two buffers of different lengths, and a view with the length of the new one over the old one throws a `RangeError`. Code that cannot use `memoryViews` reads the buffer once and takes the length from that same buffer, as `wasmMemoryBytes(memory)` does, or reads the length before the buffer: a later read never gives a shorter one.

Bun is the exception because no view of a resizable private memory is safe there. The price is paid when such a memory grows: JavaScriptCore counts each new `memory.buffer` object at the memory's full size and may collect garbage for it, so the first system call after each growth takes 0.1 to 0.2 ms longer in Bun. A program that grows in larger steps pays it less often. The exception can go when the Bun release Waffle pins contains the engine's fix.

WebKit has the same unsafe code as Bun. A page that repeated the use that crashes Bun did not crash WebKit 27.2 in 40 runs with private memory, and Safari itself was not tested. Waffle keeps the resizable buffer in WebKit because a new buffer for each growth took 0.3 to 0.4 ms there, against 2 to 4 µs. If WebKit does crash, set `RESIZE_PRIVATE_MEMORY` in `memory-views.ts` to `false` for every engine.

In Chromium, a fixed-length `memory.buffer` can be out of date for the rest of a JavaScript function in which another thread's growth became visible. It is current again when the next function starts, so it always covers an address passed to an import. Do not read an address out of shared memory and use `memory.buffer` for it in the same function: use `memoryViews`.

`packages/waffle/tooling/quality-probes/length-following-views.ts` finds views without a length and calls of `toResizableBuffer()` outside `memory-views.ts`. `bun run quality` and the tests run it.

## Growing while Workers start or stop

WebKit before 327337@main ([bug 330591](https://bugs.webkit.org/show_bug.cgi?id=330591)) can
crash a Worker's web process when a shared Wasm memory grows while another Worker instantiates
a module with it or drops its instance. An instance that is made while the memory grows can also
keep the old size, and its `memory.fill` and `memory.copy` can then trap on the new pages with "Out of
bounds memory access". The kernel repairs the size by growing the memory by one more page, but it cannot
prevent the crash. A threaded guest does all of this: every thread is a Worker on the process's memory,
and libc allocates thread stacks from the heap. Waffle cannot order a guest's `memory.grow` against
its own Workers, so on affected engines, which include Safari releases without the fix and
Playwright's WebKit build, a threaded program should reach its working heap size before it starts
threads. Link with `-Wl,--initial-memory=<bytes>`, or allocate and free the memory up front through a
pointer the compiler cannot drop (a `volatile` store or a write to the block). The
[threads guide](guides/threads-and-fork.md#start-a-pthread-and-join-it) shows the sizes involved.

## Explicit bounded declarations

An application that knows its capacity passes an issued declaration:

```ts
import { bytes, createRuntime, declareSharedMemoryPlatform } from "@waffle-os/runtime"

const sharedMemory = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(3_221_225_472),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})
const runtime = createRuntime({ sharedMemory })
```

The application asserts the capacity; Waffle does not measure it. The factory requires a positive safe-integer budget and three boolean counted kinds, and throws `TypeError` otherwise. It freezes its result. `declareSharedMemoryPlatform({ kind: "unbounded" })` declares the unbounded policy explicitly.

`createRuntime` accepts only an object issued by that factory. A literal, a spread copy, `null`, or a default-provenance platform read back from an earlier snapshot is refused with `TypeError` before any backing or Worker exists. Only an omitted or `undefined` option selects the default.

| Policy          | Default or explicit unbounded               | Explicit bounded                                                     |
| --------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| Admission       | No limit, unless a native refusal set a cap | Declared budget                                                      |
| Default group   | Growable, 65,536 pages                      | Fixed, 16,384 pages                                                  |
| Worker controls | Unbounded                                   | 64 MiB lifetime quota per process image, shared by its thread images |

Snapshots report `source: "default"` for omission and `source: "application"` for a declaration. Neither is a measurement.

## What is charged

The ledger tracks pipe registries, group memories, Waffle control buffers and declared guest memory. It is a reservation budget, not a resident-memory measurement.

Each VFS lane is recorded at its fixed size before it exists, and so are the filesystem's identity counter and each identity's section and revocation cells. Like any fixed buffer, it adds to the charged total only when the declaration counts fixed buffers: under `counts.fixedBuffer: false` it is recorded with 0 charged bytes. Standalone low-level filesystem and process construction outside a page runtime has no ledger and remains an explicit trusted embedding boundary.

Each bounded runtime's filesystem also reserves one fixed 8-byte control for [`/proc/meminfo`](vfs.md). The page publishes the ledger's charged total there. Only the filesystem kernel maps it. A cancelled startup that sent no control returns its charge immediately. Otherwise it returns at proven kernel exit, unless an embedder's Worker may have received the control, in which case it waits for collection.

The interrupt loader and link-plan loader record memory declarations from the bytes they compile. For cooperative modules you compile yourself, call `declareModuleMemory(module, source)` before launch. This is trusted embedder data on the page, not something a guest can call. A bounded runtime refuses undeclared modules.

`SharedMemoryAdmissionError` extends `ProcessError`, with errno 48 and code `ENOMEM`; process startup reports `start-failed` with `ENOMEM`. A counted native `RangeError` refunds the failed construction, records a contradiction and lowers the effective page cap to at most the remaining charges. Backing that no longer counts but that the engine has not collected yet counts toward that cap, because it still occupies the engine; once collected, its bytes are available again below the cap. A failure for an uncounted kind returns `kind: "uncounted-platform"` without changing the cap, debt or history.

### Memory of finished programs

A finished program's shared memory stays charged until the engine collects it. An engine with nothing to do may not collect for minutes, so a bounded page that starts one program after another can reach its budget with memory no program uses. When a new charge doesn't fit, the ledger therefore stops counting such memories, oldest first and only as many as the charge needs. Nothing waits, so `fork` and `posix_spawn` get the room too, and a charge that still doesn't fit is refused at once and changes nothing.

Only memory that provably no one can read or write again may stop counting: every Worker that received it physically stopped, every other mapper such as `waffle-fs` confirmed it let go, no embedder got it, and the page dropped its own handles. Memory without that proof stays debt.

The engine can still hold those bytes. Chromium, Firefox and WebKit collect and retry by themselves when they can't reserve a shared memory, but not because a page holds many touched pages. So at most half the budget may be uncounted and uncollected at once, backing of disposed runtimes included. At that limit a start is refused until the engine collects. Chromium sees only the few pages a memory starts with, not what its program touched, so it may never collect by itself before the limit. Once half the limit is uncollected, the page therefore asks Chromium for one `ArrayBuffer` larger than its allocator ever grants. Chromium reserves nothing and collects before it refuses. The request runs after the start that needed it and blocks the page while Chromium collects: 38 to 119 ms in a test that freed about 900 MiB each time, and longer with millions of live objects. It repeats after as many bytes again stopped counting, or when a start is refused that would fit once the engine collected every finished memory, but only if memory was collected since the last request. A page without a budget never asks, nor does any other engine. `uncollectedBytes` in the snapshot and in the refusal reports these bytes; they are not part of `reservedBytes` or `awaitingReleaseBytes`, and a late receipt returns nothing a second time.

## Pools, physical stops and quotas

A ticket that creates a memory group reserves its construction headroom but never owns a pooled backing. Bounded groups have fixed memory; reuse requires an exact shape and zeroes every guest-addressable byte first. Buffers exposed through `MemoryGroupHandle.buffer()` are never recycled.

Guest-memory charges return only after successful physical Worker termination and cleanup. Signals, logical exit and filesystem quiescence do not return them. Failed physical stops remain charged debt.

Each bounded Worker claims bytes from its control quota before constructing a control or pipe buffer. A process image's main and thread images share one quota, as Linux charges resource limits per thread group: the first image admitted for a shared guest backing opens it, and every later image of that backing draws on it without charging a quota of its own. Exec and fork give the new image generation its own quota. The backing's safety fence settles it: the images fence once every image stopped, or the no-agent fence of a launch no Worker ran. Neither a thread's exit nor an aborted thread launch returns anything. Settlement returns unused quota only. Consumed bytes stay as page-lifetime debt, because transferred endpoints can outlive their creator. When the fence cannot prove every image stopped, the whole shared quota stays as debt. Any other bounded Worker settles its own quota at its physical stop.

The default pipe registry reserves 1,056,792 bytes for its header, 1,024 owner rows and
65,536 cursor cells. A shared counter charges each cell before allocation and refunds it
after recycling. With `C` cells, only a reader replacing a frozen cursor can use the last
`max(1, min(194, floor(C / 4)))` cells. A Worker that stops while it holds a cell or before
a refund can leave a charge for the rest of that registry's life. A standalone pipe uses a
fixed control buffer for its own registry.

A running program uses the buffer of a pipe it closed for its next pipe, so a shell that opens pipes for hours stays within its quota. No charge is returned: the memory stays allocated. Each Worker keeps its own list of the pipe buffers it made. A word in the buffer's header says which of its pipes the buffer serves and whether the page has returned it. The page returns it once every end of the pipe is closed, the page, the process owner and the filesystem kernel have dropped it, and every Worker that could still be moving bytes on it has proven its stop. Those are the Workers of each process that had already ended, and of each live process that was started with an end of the pipe: such a process moves bytes without asking the kernel, so another of its threads can close the descriptor during a transfer. The program that made the pipe needs no proof, because the thread that reuses the buffer is the one that would move the bytes. Every other thread holds the kernel's pin on a descriptor while it transfers bytes, and a pipe cannot close under a pin. A stop that proves nothing keeps the root's later pipes from being used again. Reuse advances every ring's incarnation, so an endpoint of the old pipe is refused, and clears the page tables, so its bytes can't be read.

Under a budget the list holds every pipe buffer the Worker made. When the quota refuses a new one and a pipe of the Worker is closed but not returned yet, `pipe()` waits up to 5 seconds for the page before it fails with `ENOMEM`. It does not wait for a pipe that a process which runs on was started with, or that a Worker whose stop is unproven could reach: the page marks such a buffer as held, because nothing says when it comes back. Without a budget the list holds at most 16, because a closed pipe can then also be collected. The four 4-byte cells of the pipe's first two ends go with its buffer: each end's lifetime word names its pipe, so an endpoint of the old pipe closes nothing of the new one. A child that inherits an end still gets a lifetime cell of its own, charged to the root.

The filesystem kernel maps a pipe's existing buffers, and allocates none, only while it relays an end of the pipe to a lane in another Worker or releases a lane's reference to one. Those buffers include the pipe's root directory wake word and the root's growable pipe registry, so the kernel counts as one more mapper of that root's process directory: a command root's directory and registry are refunded only once the kernel also reports it unmapped the root's pipes, or its exit is proven. The kernel also maps every root's process directory read-only for `/proc` while the root is adopted, and counts as a mapper of it until it acknowledges dropping that mapping or its exit is proven. An unproven kernel exit keeps them charged.

Each threaded image also has a separate 12-byte control for copying its address space. It records the copy request and whether the Worker can write. The main image also uses it to exclude a filesystem producer mapping. The charge follows the park lane through Worker and process owner retirement. The main image retains it through the filesystem producer detach receipt.

### Process owner views of stderr

Each guest epoch registers its existing slot table, revocation cells, owner fault word
and, for threaded execution, exit claimant with the process owner. Secondary images
share that registration and supply their own bootstrap claim. A lane-only stop closes
admission on that claim before revoking the lane. An open release section can finish.

The page retains the backing for each registration, including a secondary whose main
image has retired. Clearing, reusing or refunding the table requires the kernel and
guest drop proofs and either settlement of every registration or proven owner exit.
An unsent registration can roll back immediately. An ambiguous send retains the hold.
A retirement acknowledgement alone cannot release it. Exposure still follows the
backing, and unproven stops retain their debt. Unrelated lane refunds remain independent.

## External roots

Root adoption constructs the charged pipe registry and publishes it into `transport.data`. Await `adoptRuntimeRoot(transport, { memory })` before reading `workerProcessPipeRegistry(transport)` or posting a bootstrap request; `memory` lists the root's declared memories, or `[]`. Include `service.rootControlGrant(pid)` as `controlGrant` in the bootstrap request and forward `shared-control-allocation` messages to `service.rootControlAllocated(pid, buffer)`. If the embedder terminates a non-group root itself, call `service.rootStopped(pid)` after successful physical termination.

## Inspect the page

`runtime.sharedMemory.snapshot()` returns tracked holders, their declared sizes and states, available capacity, awaiting-collection bytes, bytes that stopped counting before collection, and debt. `effectiveBudgetBytes` is the admission cap after counted contradictions. The cap and contradiction history survive runtime disposal and later declarations, including the default. `check(plan)` is advisory and allocates nothing. On [the new kernel](status.md#this-checkout-is-between-two-kernels), `check` counts 256 MiB for each program with threads, because every one of them gets a memory of that size. It says no although a memory of an ended program is free, which the next program would take without a new charge. A program's own private memory isn't in the snapshot.

### Filesystem connections

While a runtime runs, a process's filesystem lane returns once nothing can reach it any more: a Worker-hosted process's lane after the Worker physically stopped, the kernel confirmed it released the process and finished every request the process had running (a kernel that fails to answer keeps the charge until it is proven stopped), and the parent reaped it, since an exited child's transport and its lane stay reachable until then, the 24-byte process-owner lane and its per-image growable 128 KiB request body (8 KiB initial, charged at its 128 KiB maximum) after the guest stopped, the page dropped its join view, and the owner Worker acknowledged retirement or proved exit, each Worker's 36-byte park lane, including its runnable state, secondary task id and thread signal hint, stays deferred while any managed recipient (guest Worker, ProcessOwner, VFS kernel, or socket router) holds it, refunds once every recipient settles with proven unmapping/retirement/release/detach and while never exposed externally (a late process-service handout or embedder Worker upgrades it to wait for its receipt, and a permanent exit-proof failure on the guest Worker, ProcessOwner, or VFS kernel transitions it to permanent debt across disposal and finalization; socket lanes are no longer mapped in ProcessOwner), the process owner's 68 KiB authority lane on the VFS kernel once the kernel acknowledged its fence or proved exit and the owner reported it dropped the lane or proved exit (it is control memory, so an owner whose exit is unproven keeps it charged past disposal, and once lanes are handed out or posted to an embedder `workers.fs` Worker it waits for its receipt), and a page-hosted command's or command root's lane after its filesystem work quiesced. A memory group member's lanes and owner lane stay charged, because the group's exit proof covers its backing, not the member alone.

Each process directory carries per-image CPU accounting and a bounded start-diagnostic pool inside its single fixed-length `SharedArrayBuffer` (charged in full before construction): each process row holds an 8-byte CPU fold seqlock and secondary-slot count alongside a 48-byte main-image two-half ping-pong slot and a single 8-byte diagnostic slot index, and the directory appends a fixed 64-slot (4 KiB) secondary-thread CPU pool and a fixed 16-slot (131,328-byte) start-diagnostic tail pool shared across all rows.

### Command roots

A `runtime.run` command root's process directory, exec transfer buffer and pipe registry return once the owner acknowledged root retirement or proved exit, every image of the root's tree physically stopped, and the command that ran it settled. The owner acknowledges root retirement after it retires every image of that root and finishes their accepted requests.

### Exposed process services

Direct refund applies only while the runtime never handed out its process service. `runtime.processes()`, a `processHost`, an embedder `workers.preview1` or `workers.processOwner` Worker, a host adapter, and a guest adapter other than `installPrograms`' own Preview 1 launcher each hand it out, since its supervisor table, transports and launches reach every process directory; from then on every live and later command root keeps these charges until their receipts. The same hand-out keeps every filesystem lane charged then or later until its receipt, rolled-back lanes included, since the service's `transportFor`, `networkPathScope` and `launchWorker` and an injected host's own broker reach any process's lane.

### Custom filesystem workers

An embedder `workers.fs` Worker keeps the lanes it receives charged until their receipts. It is the kernel a process's lane attaches to, so it receives each spawned or exec'd process's lane in `attachSpawnedLane` and each lane the page connects in `attachLane`, and those lanes reach embedder code. The filesystem marks each such lane exposed as it posts it, and an exec successor's lane counts only once it is posted.

### Unposted buffers

A lane never posted to it stays the runtime's own and returns or is reused as it would be without the Worker: a `runtime.run` command root's lane, an exec successor's lane whose descriptor clone was refused, a lane whose post the host refused because disposal had begun or the kernel had failed, and the filesystem's own root lane. Command roots' exec transfer buffers and pipe registries stay refundable as well, because the Worker never receives them. Their process directories do not: the Worker receives each root's directory for `/proc`, so the filesystem marks it exposed as it posts it, and it keeps its charge until its receipt.

### Worker exit evidence

Other backing a running runtime retires stays charged until a finalization receipt, which proves local reachability only. In browsers with Web Locks, the process-owner and filesystem kernel Workers register on their lifetime anchors before receiving shared backing. Returning from `terminate()` starts the stop. A grant of the exit lock only prompts a check of the anchors, and once a stop is requested the page also re-checks them every two seconds.

### Node thread termination

A host whose `terminate()` returns a promise that fulfills once the thread ended, as Node's `worker_threads` does, also prompts one check then; a rejected stop prompts nothing. Node removes a terminated thread's locks without waking waiters in other threads, so the page's exit-lock request is granted only once the page next makes or releases a lock, and without this check the proof would wait for a re-check that does not keep Node alive. Node's `query()` also lists only the calling thread's locks, so the page never sees a running Worker's anchor requests there; on Node the anchors prove an exit only after that promise fulfilled, and no grant or re-check reports one before.

### When charges return

The process owner keeps unacknowledged backing charged until the anchors prove exit. That proof can return a charge after runtime disposal. The filesystem waits for kernel exit proof before returning lanes or letting runtime disposal release the page guard. With an embedder `workers.fs` Worker the proof still gates disposal and the page guard, but returns no lane posted to that Worker: those lanes wait for their receipts.

### Missing exit evidence

If no proof comes within three re-check intervals, `dispose()` rejects and the charges and the guard stay held, but disposal goes on: a late proof finishes it, and a later `dispose()` waits for it again. Neither the re-check nor a caller's bound keeps a host process such as Node alive. If the lock manager refuses the wait or the anchors are lost, the exit can never be proven, and disposal rejects for good with the charges and the guard held. A kernel that has not yet identified itself on its anchors has received no backing, so disposal cancels its startup and stops it without waiting.

### Startup and stop failures

Bun uses its native Worker stop path. A failed startup follows the same rule: when it cannot stop a filesystem Worker it already started, `createRuntime()` throws an `AggregateError` holding both failures and keeps the charges and the page guard. So does a construction that fails after the filesystem started, such as an embedder `programs` option whose getter throws: `createRuntime()` stops the filesystem's Workers and rethrows, and returns the charges and frees the page once the kernel's exit is proven, at once under Bun, or, when a Worker cannot stop, throws that `AggregateError` and keeps the charges and the page guard.

### Retrying a stop

It still sends the live kernel its shutdown request, so the kernel releases its workspace locks, and once the kernel answers, or its shutdown deadline passes, the filesystem tries the stop again. A retry that stops the Workers returns the charges and frees the page once the exit is proven; one that throws keeps them. A terminate that throws, wherever the stop came from, leaves that Worker to be stopped again: disposal retries it and reports the failure. A failure after the Workers stopped, such as the final sync, is reported without holding the page.

### Shutdown deadlines

Disposal first asks the kernel to end every wait that only another owner, a change or the page could end: workspace lock waits, file lock waits and watch reads. From then on `filesystem.shutdownTimeoutMs` (default 10,000 ms) bounds how long the page may see no answer and no finished storage call while any request waits on the kernel: a request already in flight, a lane release, the drain, and the shutdown with its final sync. Each answer restarts it, and so does each finished storage call the page sees. Each of a filesystem's OPFS I/O Workers counts its own in a fixed 4-byte control that no other Worker writes, and the page reads them ten times per limit while disposal waits. That control returns its charge at the Worker's proven exit, or at once if the Worker certainly never received it. An exit that cannot be proven leaves it as debt, and an embedder's Worker keeps it charged until collection. Waits on guest code, such as an open filesystem section, a consumer stop or an `onDispose` hook, do not count.

### Unresponsive kernels

A kernel that cannot be sent that first request is treated as lost at once, and disposal rejects with that loss. A kernel still running at the deadline is treated as lost: every call waiting on it rejects with a `VfsOwnerLostError` saying unsynced writes may be lost, and its Workers are stopped. Once their exit is proven the page is freed and disposal rejects with that error. If they cannot be stopped, disposal rejects with an `AggregateError` holding the loss and the stop failure, and the page stays reserved. Otherwise disposal returns at once each charge whose backing is provably unmapped and unreachable:

- admission headroom and the filesystem's capacity promise, which have no backing;
- idle pooled groups, and retired groups, when every member that ever mapped the backing proved its exit and the application was never handed a buffer of it;
- filesystem lanes the runtime minted for itself, which went only to its own Workers, unless a group's member exit is unproven or the lanes were posted to an embedder `workers.fs` Worker.

Everything else keeps its charge until its own receipt. A launched member released without an exit proof, such as one parked in a closed futex wait or one on an engine with no Web Locks, may let the group reuse its pages, but its backing is never refunded at disposal; a reservation aborted before launch never mapped it. The exit proof is the owner taking the member's exit lock, and one residual is accepted: a member that launched but stopped before its Worker took the lock counts as proven unmapped once the owner takes it, although the terminated Worker may not yet have let go of the backing. A group whose member stop failed is debt, and while it remains no lane is refunded either. Other control buffers and pipe registries are never refunded at disposal either: the shared control allocator also serves embedder transports, such as an adopted root's process directory, and the root's pipe registry and control grant reach its embedder. The filesystem's identity counter and its runtime-wide revocation word are control buffers too: every identity carries them. Each identity's own section and revocation cells share its slot table's charge. A lane from `filesystem.createIdentity()`, a group that is still draining and, while a member exit is unproven, every lane keeps its charge too. Each buffer `MemoryGroupHandle.buffer()` returns gets its own receipt when it is handed out, so a growable group's buffer from before a growth keeps the backing charged after the newer buffer and the memory are collected. ECMAScript never promises that a finalization callback runs, so such a charge can stay for the page's life. Failed-stop debt never clears.

## Runtime audio and media owners

`runtime.audio()` and `runtime.media()` load their page owners lazily on first call and construct no growable shared backing. Calling `createRuntime()`, activating processes, or creating a session allocates zero shared audio or media bytes until a grant is actually minted.

Each audio grant charges its 64-byte revocation cell and fixed stream-slot rings (256-byte header plus 128 KiB default PCM data per slot) through the page `RuntimeReservations` ledger under the `"control"` kind. Each media grant charges its 64-byte revocation cell, handshake and reader controls, fixed command and reply rings (256 KiB and 64 KiB defaults), and fixed upload and download arenas (2 MiB and 4 MiB defaults) through the same ledger; the media service Worker also reserves a 64-byte reader fence when it first starts.

When an embedder supplies `workers.media`, the runtime marks the reader fence and each posted grant as exposed before handing them to the Worker. A successful stop ends the mapping hold. The ledger still waits for collection of the exposed buffers. A grant that never reaches that Worker needs no such hold.

Public grants let the page revoke access with `dispose()` and wait for the service to stop with `retired()`. The runtime keeps the ports and shared buffers private. When an unclaimed grant retires, the runtime closes its unused port and returns its charges. This also applies to grants created through sessions.

Once an internal caller claims a connection, it owns settlement. A Worker can keep a clone of a shared buffer after the page wrapper is collected. Charges therefore stay deferred until the caller proves that the service and all guest Workers have released the mapping. A missing exit proof leaves permanent debt.

## Runtime network owner

The loopback network uses no shared memory. Its queues are ordinary `ArrayBuffer`s on the page, made as bytes are written and dropped as they are read, so they are not charged to the ledger. They are never posted to a guest. [Virtual network capacity](network.md#virtual-network-capacity) gives the bounds.
