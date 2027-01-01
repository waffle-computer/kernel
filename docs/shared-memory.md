# Shared-memory reservations

Every page runtime records its shared backing in one page-wide reservation ledger. The default policy records each holder without enforcing a page-wide budget. Individual allocations remain subject to runtime and browser limits. Waffle does not probe the browser for a safe memory limit.

```ts
import { createRuntime } from "@waffle-os/runtime"

const runtime = createRuntime()
```

## Size for Safari

Safari, especially on iOS, reserves the whole `maxByteLength` of a growable `SharedArrayBuffer` and the whole maximum of a shared WebAssembly memory when it is constructed. A zero initial length is not zero cost. So do not create growable backing ahead of the data it will hold, and count the full declared maximum against the iPhone reservation budget, never `byteLength` or the initial pages. This is a budgeting rule for new code, not an explanation of any particular past failure.

On WebKit a terminated Worker still parked in an untimed native wait can keep shared backing reserved.

The kernel keeps its tables and file cache in shared memory.
Ordinary Wasm programs use those tables through the kernel in their own Worker.
A [program with JavaScript](guides/program-adapters.md) runs in a separate
Worker without a mapping of the tables.

How much memory a program with shared memory can have depends on what it begins with:

- A program that begins with at most 256 MiB (4,096 Wasm pages) can grow to 256 MiB,
  whatever maximum it declares. These programs all use the same pool.
- A program that begins with more can grow to the maximum it declares, up to 3.75 GiB
  (61,440 pages). Set its initial size above 256 MiB to ask for a large heap.
- A program that begins with more than 3.75 GiB does not start.

If the page's budget or the browser has no room for a large program's maximum, the
program starts with its initial size as the maximum and can't grow. The page's console
says so. If the initial size doesn't fit either, the program does not start. A start
by the page fails with `ENOMEM`. `exec` and `posix_spawn` give `ENOMEM` when the
page's budget is used up or all 32 shared memories are in use. If the browser refuses
the memory after `exec` has given up the old program, the process ends with `SIGKILL`.
On a full page another program can also take the room at that moment, with the same result.

The runtime keeps each shared memory for a later program, because browsers don't
return one reliably while the page lives. A memory of a large program goes only to
other large programs. All shared memories together can use 4 GiB. After one program
has filled 3.75 GiB, 256 MiB are left for new memories until the page is reloaded.

`fork` in a program with threads reserves a second memory before it answers. It fails
with `ENOMEM` if the budget, the 4 GiB or the 32 memories have no room for that. The
reservation ends when the child calls `exec` or exits before its parent needed it.
`vfork` in such a program is the C library's `fork`. `posix_spawn` reserves nothing for the parent.

The second memory of a large program has the program's maximum if there is room for that.
If not, the runtime asks for the next power of two above the size that the program has when
it forks, and then for exactly that size. With 272 MiB and a maximum of 1 GiB it asks for
1 GiB, 512 MiB and 272 MiB. It leaves out a power of two that isn't below the maximum. The
child, or the parent when it goes on there, can grow to what it got. If a free memory is
large enough for the fork, the runtime may use that one, even if it has less than the maximum.

So a program that grows between two forks can use one memory for its children again and
again, also when there is no room for its maximum twice. The price is room for others:

- Fewer children fit at the same time. One that needs 272 MiB can hold a memory of 512 MiB
  until it calls `exec` or exits.
- The memory stays reserved after that. Once the program has grown past 512 MiB, that memory
  is too small for its next child, and the room it takes can be missing for a new one.

The full maximum counts against the page's budget before the memory is made. On WebKit,
Waffle reserves another 64 pages (4 MiB) so an instance can
[catch up with concurrent growth](#growing-while-workers-start-or-stop).

`verifyWasiGuest` applies the same rule at build time and fails the build of a program
that would get less than the maximum it declares. A build tool that sizes its own
programs imports `admittedMaximumPages`, `THREAD_DEFAULT_MEMORY_PAGES` and
`SHARED_MEMORY_MAX_PAGES` from `@waffle-os/runtime/tooling`. `admittedMaximumPages` takes
and returns 64 KiB Wasm pages. `PROGRAM_MAX_MEMORY_BYTES` from the same entry is in bytes.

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

In Bun, use the fixed-length buffer for private memory. A view of a resizable
private memory can crash the engine.

In Chromium, a fixed-length `memory.buffer` can be out of date for the rest of a JavaScript function in which another thread's growth became visible. It is current again when the next function starts, so it always covers an address passed to an import. Do not read an address out of shared memory and use `memory.buffer` for it in the same function: use `memoryViews`.

`packages/waffle/tooling/quality-probes/length-following-views.ts` finds views without a length and calls of `toResizableBuffer()` outside `memory-views.ts`. `bun run quality` and the tests run it.

## Growing while Workers start or stop

WebKit before 327337@main ([bug 330591](https://bugs.webkit.org/show_bug.cgi?id=330591)) can
crash a Worker's web process when a shared Wasm memory grows while another Worker instantiates
a module with it or drops its instance. An instance that is made while the memory grows can also
keep the old size, and its `memory.fill` and `memory.copy` can then trap on the new pages with "Out of
bounds memory access". The kernel repairs the size by growing the memory by one more page, but it cannot
prevent the crash. A threaded guest does all of this: threads run in instances that share the process memory,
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

Snapshots report `source: "default"` for omission and `source: "application"` for a declaration. Neither is a measurement.

## What is charged

The page records the shared buffers of the running system, including the
kernel tables. The reservation covers the declared maximum of a growable
allocation. `snapshot()` reports reservations, not resident memory.
Private program heaps do not appear there.

Files that programs map with `MAP_SHARED` count too. The page makes a shared
buffer for each part of a file that is mapped, and charges it until nobody uses
that part any more. When the declared budget or the browser has no room for
another one, `mmap` fails with `ENOMEM`.

Startup can fail with `SharedMemoryAdmissionError` when the system's own
buffers do not fit. A program that has no room for its shared memory does
not start. If something else takes the room at the same moment, the program
can already have its memory. It then keeps running, and `onError` reports the problem.
Do not treat this option as a hard limit on guest memory.

`check(plan)` is an estimate for a new memory. It doesn't know whether the browser has room, or
whether the program can use the memory of one that has ended.

### Memory of finished programs

The kernel can reuse a memory after its program exits. It clears the old
contents before another program runs. An idle shared memory still occupies
space. The page keeps the system's buffers charged until its Workers have
finished with them, which can be later than `dispose()`.

The kernel also limits the memory its programs use together. Its default
budget is 8 GiB, including at most 4 GiB of shared program memory. It keeps
256 MiB available for programs of at most 16 MiB. Browser limits can be lower.

## Inspect the page

```ts
const snapshot = runtime.sharedMemory.snapshot()
console.log(snapshot.effectiveBudgetBytes)
```

`runtime.sharedMemory.check(plan)` estimates whether a launch fits without
allocating anything. It counts a new shared memory at the maximum above.
It can refuse a plan when the kernel could reuse a memory that is already
charged. The browser can also refuse an allocation that passed the check.
