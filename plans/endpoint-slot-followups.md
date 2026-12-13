# Endpoint slot follow-ups

Approved follow-ups remain for lane costs and endpoint handling. Threads already
run on their own lanes. Exact spawn staging and the killable attach wait are implemented.

Every pipe end, terminal endpoint, device and host stream a kernel-attached descriptor table binds
now holds a kernel slot with its exact grant. Direct slot operations usually take one lane request.
`INSTALL_PIPE` installs both ends of a pipe in one request, and `CLOSE_MANY` closes a
batch (exit, the exec sweep), so the remaining per-descriptor cost falls on single `dup`, `dup2`
and `close` calls and on device opens. Guest descriptor numbers are the kernel's slot numbers. A lane adopts a slot
another lane of its process created on first use, and its exec or spawn exports every slot the
process holds, adopting the ones it never used.

## 1. Redirection and descriptor moves

Exact `posix_spawn` needs no move hint. The [process owner](../packages/waffle/proc/owner/spawn.ts)
[plans the file actions in order](../packages/waffle/proc/owner/exact-stage.ts) and sends the
kernel work in one [`STAGE_CONTEXT` request](../packages/waffle/proc/owner/kernel-lane.ts)
for an ordinary spawn. Adding `dup2(source, target)` followed by `close(source)` costs no
extra staging request. The [kernel](../packages/waffle/vfs/kernel/process-table.ts) works
on a copy of the parent's table. Installing child bindings and collecting a suspended FIFO
open are separate operations.

The [libc fixture](../packages/waffle/tests/fixtures/libc-posix-spawn-exec.c) checks redirected
output, source closure and self-duplication. A spawn `dup2` can target a free slot and clears
`FD_CLOEXEC` even when both numbers are equal. A later close then removes that descriptor.
Intervening actions can still use the source before the close. Preserve
[error order and the parent's descriptors](../packages/waffle/tests/posix-spawn-exec.test.ts)
on failure.

On the live table, a successful `dup2` to a different slot and a separate `close` of the
source still take two requests. [`fd_renumber`](../packages/waffle/core/descriptors.ts)
requires both descriptors to be open. Moving a descriptor to itself does nothing. For
distinct slots it uses
[`Dup2Flag.MOVE`](../packages/waffle/vfs/transport/slot-description.ts),
[freeing the source](../packages/waffle/tests/one-numbering.test.ts) in the same request
while [preserving its close-on-exec flag](../packages/waffle/vfs/kernel/ofd.ts).
Shell redirection remains unexamined. Check its actual call sequence before proposing a change.

## 2. A cheaper lane round trip

The [dispatcher](../packages/waffle/vfs/transport/kernel-dispatcher.ts) already replies to
successful `DUP` and `CLOSE` requests before asynchronous cleanup. The
[slot handlers](../packages/waffle/vfs/transport/kernel-ops-p2.ts) for `INSTALL_ENDPOINT`,
`INSTALL_PIPE`, `NARROW_GRANT` and `DESCRIBE_SLOT` also reply inline. Keep the current dispatch.

A bounded spin on the guest's reply word before parking remains untested. Measure it with the
endpoint microbenchmarks (pipe create and close, pipe-end dup and close, `/dev/null` open and
close) and the spawn latency benchmark on Bun and in Chromium, Firefox and WebKit Workers.
Keep it only if it pays without costing idle CPU.

## 3. Endpoints another realm holds

Pipe ends are relayed. A lane that installs a pipe end hands the kernel the ring reference it owns;
another lane of the process reaches the end with `ENDPOINT_IO`, which the kernel serves from a
mapping of the pipe it asks the page for, and the process's last close of the end releases the
reference from whichever lane closes it (`vfs/kernel/endpoint-holds.ts`,
`vfs/worker/pipe-ring-relay.ts`, `core/relay/pipe.ts`).

An anonymous end shares its `PipeEndpoint.fdflags` word across direct holders and relayed
lanes. The paired pipe notice carries both words. A direct end installed separately posts
its word under a fresh id at installation. The kernel maps a word on a status request or
when an ordinary transfer would block, then drops the mapping on the description's last
release. See `tests/endpoint-relay-nonblock.test.ts`, `tests/pipe-status-lifetime.test.ts`
and the Linux comparison in `tests/pthread-conformance/io.c`.

Synthetic `/etc` files and the root's page terminal destinations are relayed too. A synthetic
file's slot names the file as its device unit and carries the id of the offset cell its opener
posted to the page; another lane builds the text itself and reads, seeks and tells through
`ENDPOINT_IO`, which the kernel runs on the cell (`core/relay/synthetic.ts`,
`vfs/worker/cell-relay.ts`, `browser/process-broker/served-cells.ts`). A runtime terminal's
slot names its destination, and another lane writes it through its own terminal output buffer
(`installRuntimeTerminals` in `browser/runtime-terminals.ts`). Importing a token and adopting a
slot both record the original destination and whether the guest sees it as a pipe. An exact
spawn from another thread keeps that destination even after `dup2`. The default launcher's
stdin is a named destination too, read as end of file. A pseudoterminal endpoint is held by the process's
epoch in the process owner: a lane that installs it hands the kernel the hold, another lane reaches
it through its own image's owner request area (`installRelayedTerminals` in
`proc/tty/relayed.ts`), and the process's last close releases the hold once, from the lane that
installed it or through the page (`vfs/worker/kernel-endpoint-holds.ts`).

A sibling can pass the default launcher's stdio and a file opened by main to `posix_spawn`.
The child and parent share the file offset. A threaded process still refuses exec.

- Exec and spawn carry a relayed pipe end or FIFO end by its kernel slot (`ResourceKind.ENDPOINT`).
  The kernel clones such a slot only when it relays the end by slot (`ProcessFdTable.relaysBySlot`):
  a pipe end whose ring the parent's table holds, or a FIFO end. It gives the child's or successor's
  table a ring reference of its own on a pipe end through the page map
  (`ProcessFdTable.inheritHolds`, `PipeRingRelay.reserve`); the relay keys each mapping by that
  reference's hold id, so the parent's close never unmaps the child's end. The child's lane adopts
  the slot through the relay (`DescriptorTable.adoptEndpoint`). A rolled-back exec successor
  releases its references. What still fails `ENOTSUP` is every unmappable endpoint: a relayed
  pseudoterminal, a synthetic file another thread opened and an opaque callback stream. A spawned child that imported a
  relayed end runs one lane and may fork. A Phase 1 fork child exits with its parent
  (`FsContextTable.release`), so it borrows the parent's ring references with its slot table
  (`FsContextTable.enterForkChild`), reserves none, and its close releases nothing; an ordinary fork
  with open pipes pays no relay trip. The fork child's exec successor may outlive the forking
  process, so it reserves its own references, only for the ends it keeps by slot: an exact exec's
  `sourceFds`, or a legacy exec's kernel slot resources (`StageContextRequest.endpointFds`), never
  an end its bindings carry by ring transfer. The kernel takes the sources before the first
  reservation and pins each description until its reservation is held, so a close of the parent's
  last slot meanwhile releases the parent's reference only after the child holds its own. A FIFO end
  keeps its reservation on the description, so a child, successor or fork child shares it and takes
  none. A page root's kernel context runs for no task (only a spawned child is bound to one, in
  `browser/process-broker/spawn-receipts.ts`), so a root's exec successor has no pid to reserve for
  and a root exec that carries a relayed end fails `ENOTSUP`. Supporting that case would first
  require binding the root's context to its task.
- A child's relayed end pays an `ENDPOINT_IO` round trip per read or write. On Bun, a 1-byte or
  64-byte write followed by a read takes 24 to 25 µs relayed against 2.2 to 2.9 µs on a ring the
  lane maps itself (`tests/endpoint-relay-benchmark.ts`, 7 runs of 5000 rounds). That bounds a
  pipeline spawned from a non-main thread by the number of calls, not the bytes. A child that maps
  the ring itself, through the page, would remove it; measure the browsers first.
- Streams an embedder passes as a Worker's stdio (`WorkerExecutor.stdio`) and the `Wasi` callback
  terminal stay `ENOTSUP` for good; the default launcher uses neither.
- Every process Worker's bootstrap installs the pipe-end relay (`fs.relayedEndpoints()`) before
  guest code runs, so a FIFO open can adopt its end. The thread launch admits each thread image with the
  owner's `ADMIT_THREAD` and installs all four on its lane's descriptor table: the pipe-end relay
  with the process directory's wake word, the guest's own stop check and a signal probe that sees
  only process-wide work (a fatal signal, a stop, a continue, an exec's quiesce), since a thread
  other than the main one takes no catchable signal; the synthetic-file relay, without which a
  thread's read of an `/etc/hosts` or `/etc/resolv.conf` descriptor its main thread opened finds no
  materializer and fails; the runtime terminals with the lane's own terminal output buffer; and
  the relayed terminals with the thread image's owner terminal transport. A `WorkerProcessClient`
  with an owner channel names its `SignalClaim`, and every non-main image's names
  `SignalClaim.PROCESS_WIDE`; the owner treats every image admitted by
  `ADMIT_THREAD` the same way, so a catchable signal stays pending for the main thread. A relayed end of a pipe from another root rechecks every 10 ms, since its
  ring notifies a word the lane cannot map.
- A lane that claims a `RELEASE_HERE` reply owes the pipe ring or terminal release.
  [Worker shutdown](../packages/waffle/browser/process-broker/worker-image.ts) gives the
  lane a bounded wait to finish. If the Worker stops inside the release, the
  [launcher reports it](../packages/waffle/tests/default-launcher-thread-images.test.ts).
  The ring reference then waits for process revocation and a terminal hold can last
  until its owner epoch ends. A future threaded exec must account for these holds
  because the successor keeps the same pid.
- [Threaded callers cannot exec today](../packages/waffle/browser/process-broker/process-images.ts).
  The [process owner](../packages/waffle/proc/owner/service.ts) keeps a retired image
  until its requests settle. Before enabling threaded exec, ensure
  `handleTtyRetainTransfer` refuses a retired image even while it remains in the table.
- A [child that inherits a relayed end](../packages/waffle/tests/endpoint-export.test.ts)
  keeps its own hold on the pipe mapping after the installer exits.
  [Posted cells](../packages/waffle/browser/process-broker/served-cells.ts) and
  [known pipes](../packages/waffle/browser/process-broker/served-pipes.ts) can be served
  while unrelated notices are in flight. Only a missing id enters
  [`NoticeWaits`](../packages/waffle/browser/process-broker/notice-waits.ts). Its own notice
  wakes the request, as does [release of the requested cell](../packages/waffle/tests/pipe-status-lifetime.test.ts).
  To decide that a notice is lost, the page checks the installer's root if known, or
  [all roots if unknown](../packages/waffle/tests/served-cursors.test.ts). In the latter case
  unrelated notices can delay a negative answer and the
  [fault report for a missing pipe mapping](../packages/waffle/vfs/worker/pipe-ring-relay.ts).
  Only revisit root attribution if that reporting delay needs a bound.

Done when a lane in one Worker can read and write a pipe end, terminal or host stream whose stream
another Worker holds, and exec or spawn from that lane carries it, with a test that drives I/O both
ways. Pipe ends and FIFO ends meet this (`tests/endpoint-relay-waits.test.ts`,
`tests/endpoint-export.test.ts`, `tests/fifo-ends-across-processes.test.ts`).

## 4. Killable attach wait

Implemented. A [granted sibling](../packages/waffle/browser/worker.ts) waits for filesystem
attachment before guest entry. [`settleAttachSync`](../packages/waffle/vfs/transport/guest-client.ts)
uses the [killable wait rules](../docs/host-abi.md#kernel-internal-waits-are-killable-only).
A fatal signal unwinds the wait. A caught signal stays pending without causing `EINTR`.
A job stop parks the lane until `SIGCONT`, after which it still needs the acknowledgement.
The [attach controls](../packages/waffle/tests/attach-wait-killable.test.ts) cover these
signal cases. The [launch tests](../packages/waffle/tests/thread-launch-order.test.ts)
hold the acknowledgement through stop and continue, and verify that a kill can end the
stopped sibling before guest entry.
