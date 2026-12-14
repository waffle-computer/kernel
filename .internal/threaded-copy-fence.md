# Copying a threaded address space

## Scope and prior art

A Wasm instance can store or grow memory until it reaches a supervised checkpoint.
A host import can also write through a guest view after a blocking wait. A wait
registration describes how to wake a futex. It says nothing about later writes.

Linux (007722b82, kernel/fork.c, copy_mm) and gVisor (c872f43d2,
pkg/sentry/kernel/task_clone.go, Task.Clone) separate the address space snapshot
from the lifetime of the tasks that use it. Waffle needs a short pause because
WebAssembly.Memory lacks copy-on-write. The built-in Atomics operations and
the existing owner doorbell provide the necessary ordering. A mutex library
cannot cover direct Wasm stores or park a Worker blocked in a native futex.

## Threat model and non-goals

Guest bytes, callbacks, waits and timing are untrusted. Only private controls,
the owner membership record and physical stop witnesses establish quiescence.
Refuse a copy if a retired writer lacks a witness or the filesystem can write
through a producer mapping. Leave unsupported executors, memory groups,
graphics, application locks and signal-handler fork outside this contract.
Compiler admission, child backing, descriptor snapshot and publication belong
to separate changes. This step keeps threaded fork disabled.

## Ownership and ordering

OwnerThreads closes permit and entry admission in its existing epoch before
requesting a pause from every granted peer of the captured caller. Its scoped
copy operation joins cancellation before reopening admission. Retirement,
owner loss, refusal or acquisition expiry cancels the attempt. Existing job
stop tokens and acknowledgements remain independent.

Each threaded park attachment owns a separately charged control. The owner
publishes the attempt before sampling writers. Each Worker publishes inactivity
before sleeping and reclaims write access before checking the attempt again.
Sequentially consistent atomics exclude a successful write admission racing a
successful snapshot. Wasm execution, growth and synchronous scatter stay active
until the next safe boundary. The Worker can service a job stop inside a copy
pause. A copy request never cancels an I/O operation or notifies a guest futex.

The VFS reader can drain into one existing frame copy per Worker while inactive.
It leaves the scatter cursor in place, rings the kernel immediately and refuses
the copy before acknowledging a second outstanding frame. The socket router
finishes each request independently. Its private bounded reply lane holds the
payload and address until the Worker can scatter and request the next frame.
The page excludes producer attachment across the copy through the main control.

## Verification

Exercise both caller roles, bootstrap and retirement races, blocked and late
I/O, retention exhaustion, signal delivery, job control, growth and cancellation
with barriers. Repeat focused tests three times, then run the runtime suite,
quality, complexity and bundle comparison. Compare threaded exec and browser
VFS workloads with the unmodified checkout.
