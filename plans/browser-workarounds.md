# Browser workaround evidence

Each entry identifies an active workaround, the environments that needed it, and the evidence
required to remove it. Versions identify recorded runs. Unmeasured environments have unknown
scope. Linux Playwright WebKit, shipped macOS Safari, iOS Simulator Safari, and physical iPhone
results are separate. [Tracking issue](https://github.com/waffle-computer/kernel/issues/303).

**Reproduced** means a recorded run observed the behavior. A browser defect requires an isolated
control. **Suspected** marks a proposed explanation awaiting proof. **Reported** means an upstream
report exists. **Fixed** names the layer where the correction landed. **Retired** means Waffle
removed the workaround after its removal check. An active workaround can fix a Waffle symptom
while the underlying behavior persists.

## Guest watch loses a wake after a quiet write

- **Site.** The notification relay uses reusable blocking wait Workers for guest watch forwarding.
  [Relay](../packages/waffle/browser/notification-worker.ts) and
  [blocking wait](../packages/waffle/browser/notification-blocking-wait.ts).
- **Evidence.** Reproduced on Linux with Playwright 1.64.1, WebKit 2370 (27.2). Native
  `Atomics.notify` returned 1, but the relay's `Atomics.waitAsync` promise stayed pending. An
  isolated native Worker resumed after an unrelated message, without a second notify. The pinned
  WebKit source locates the gap between checking timers and registering the timer wake callback.
  Waffle fixed the relay in PR 375. The old relay stalled at handoff 13,889. The fixed relay passed
  200,000 handoffs and 200 fresh guest-watch contexts. The unchanged watch also passed on
  Chromium 156 and Firefox 157. The Linux distribution and exact versions for those two controls
  are unknown. Scope on macOS Safari, iOS Simulator Safari, and physical iPhone is unknown.
  See the [relay fix](https://github.com/waffle-computer/kernel/pull/375) and
  [handoff runner](../packages/waffle/tests/notification-race-browser-runner.ts).
- **Cost.** Up to three reusable blocking wait Workers per guest, started only once the guest
  parks in a notification wait and waiting only while it stays parked. A guest that never
  blocks there (the Browser engine's event loop) starts none. The relay remains event-driven.
- **Removal check.** Before switching back to native async waits, repeat the isolated handoffs
  and real quiet and socket-ordered watch writes with the workaround disabled on supported
  affected engines. Require each successful notify to settle without an unrelated message and
  the guest to receive the notice. Retain the blocking-worker path as a positive control.

## Timed async waits lose their wake

- **Site.** `atomicsWaitAsyncFor` in
  [host intrinsics](../packages/waffle/proc/intrinsics/host.ts) keeps each finite-timeout async
  wait a fresh native timed wait and adds a `setTimeout` just after its deadline. The timer wakes
  the Worker, yields one task so a native result already due wins, and otherwise reads the cell:
  changed settles `"ok"`, unchanged `"timed-out"`. WebKit also delivers native wakes late (230 of
  698 count-1 notifies arrived after a 2 ms grace in review), so the result is a hint; every
  caller rechecks its own state, and every served cell is incremented or cleared before its
  notify. "ok" never reports a notify from before the call, a zero timeout is a synchronous poll,
  and the native waiter leaves at its own deadline, so none lingers to take a later count-1
  notify. Deadlines past the host timer limit get no backstop, like untimed waits. Used by the
  thread service's pipe and offset waits, the filesystem request-memory retirement and
  quiescence waits (50 ms recheck) and the VFS guest client's reply wait (50 ms) in
  `vfs/transport/`. The VFS kernel's doorbell waits have no timeout. One interval, nominally
  250 ms, replaces the waits of all attached lanes and serves any request it finds
  (`DoorbellWaits` in `vfs/transport/dispatcher-state.ts`). An earlier version shared one untimed native wait per view; review found it left
  waiters that took count-1 notifies, reported notifies from before a retry, and turned zero
  timeouts async.
- **Evidence.** Reproduced on Linux with Playwright 1.64.1, WebKit 2370 (27.2). This is the same
  lost resolution wake as the guest watch entry above, much more frequent for timed waits. A
  Worker looping `Atomics.waitAsync(word, 0, seen, 10)` against a Worker that notifies every 0 to
  3 ms stops after 6 to 8 waits; untimed, 2 of 12 pages stopped within 30 s. After one lost wake,
  other async waits in that Worker stop too, until a message or timer wakes it. In Waffle this made
  the WebKit `threads-runtime` suite time out on "sibling descriptor reuse" in about 2 to 5 percent
  of loaded runs (4 of 240 on main, 5 of 240 before PR 598), because the thread service's stdin
  wait never settled; 0 of 240 with the helper. Chromium 156 and Firefox 157 never stalled. Raw
  untimed waits that follow timed waits in the same Worker stalled in 2 of 3 WebKit runs of the
  browser check, which is why the teardown loops recheck and the open loops below matter.
  Scope on macOS Safari, iOS Simulator Safari, and physical iPhone is unknown.
  [Browser check](../packages/waffle/tests/wait-async-browser-runner.ts).
- **Cost.** One host timer per pending timed wait. Teardown waits recheck every 50 ms. The VFS
  kernel has one interval for all its lanes, and each pass gives every idle lane a new wait.
- **Removal check.** Run the browser check with the helper replaced by native timed waits on each
  supported engine; remove the helper when the native run never stalls.
- **Open.** These `waitAsync` loops have no backstop and can still hang on WebKit when a wake is
  lost: the network ring's 100 ms write wait (`browser/net/ring.ts`) and its reader wait
  (`browser/net/host.ts`, through `RingReader.waitAsync` in `browser/net/ring.ts`),
  `waitForVfsQuiescence` (`vfs/runtime-bridge.ts`), the pipe relay (`waitChanged` in
  `proc/pipes.ts`), and the process broker and terminal input loops in `browser/`. The VFS guest
  client's untimed reply wait stalled the WebKit `threads-runtime` fd cases in about half of runs
  (the thread service's 10 ms stdin wait lost a wake first) until it moved to the helper and the
  kernel doorbell was rechecked. Each loop rechecks its state, so a bounded
  `atomicsWaitAsyncFor` recheck would cover it. The network ring and quiescence tests replace the
  global `Atomics.waitAsync` to count or race waits, so they need a seam on the captured intrinsic
  first. Measure the idle timer cost before converting the long-lived loops.
  The GPU command ring needs fresh admission before a backstop reads a cell after
  grant sealing or service reader shutdown. Alternatively, request a recheck without
  reading the ring.

## An unfinished async wait keeps its page in memory

- **Site.** `pageWaits` in [page-waits.ts](../packages/waffle/proc/intrinsics/page-waits.ts), which
  every `Atomics.waitAsync` of a page goes through. When the browser says that the page goes away for
  good, it notifies the words its unfinished waits watch, and a wait begun later never settles. A
  `pagehide` made by a script does nothing. Workers get the native function.
- **Evidence.** Reproduced on Linux with Firefox 162.0.2 and
  [reported](https://bugzilla.mozilla.org/show_bug.cgi?id=2077868). Firefox keeps an unfinished
  wait's promise alive until the wait ends or its memory is collected. Once what runs after the wait
  can reach that memory, neither happens, and the whole page stays: its scripts, heaps and shared
  memory. A wait with a timeout keeps the page even without that. An idle runtime has one such wait,
  for the end of its pipes. A console reloaded 60 times grew from 1.1 to 4.8 GB, and 60 pages were
  still alive after Firefox was asked to free memory. Chromium freed the same pages.
- **Limit.** A page that enters the back/forward cache keeps its waits, so a page dropped from that
  cache is not covered. Firefox did not put a page with a runtime there in any recorded run.
  A page without a runtime that Firefox brought back had working waits, old and new.
  `document.open()` removes the listener: the page's waits go on working, but its end is not noticed.
- **Cost.** A weak reference and a map entry for each unfinished wait of a page.
- **Removal check.** Return the native function and run the page release case of the
  [wait runner](../packages/waffle/tests/wait-async-browser-runner.ts) on every supported Firefox.

## A sleeping Worker holds up garbage collection

- **Site.** `sleep` in [core.ts](../packages/waffle/proc/intrinsics/core.ts), which every blocking
  wait of the runtime and its guests goes through. A lint rule rejects a direct `Atomics.wait`. In
  JavaScriptCore a wait longer than 16 ms wakes after 16 ms, then after twice as long each time, up
  to 10 s, and allocates a kilobyte before it sleeps again. Other engines get the native wait.
- **Evidence.** Reproduced on Linux with Playwright 1.65.2, WebKit 2388 (27.2). All heaps of a page
  share the threads that help with a collection. A Worker that blocks while its own heap is being
  collected keeps them, because only that Worker can end the collection. The next heap that has to
  collect at once then waits without a limit, and when it is the page's, the page stands still until
  the Worker wakes. A woken Worker continues its collection when it allocates. The allocation
  can leave a collection in progress, so the page can still pause for one step, up to 10 s.
- **Cost.** An idle Worker wakes every 10 s. A bare `notify` without a change of the word is lost
  when it falls between two sleeps. A program cannot rely on one anyway, because a waiter can miss
  it just before it falls asleep. The runtime changes the word first, repeats the notify or
  checks a private close flag before each further step.
- **Removal check.** Disable the steps on the WebKit versions in use, and let a dozen programs
  sleep for seconds at a time while the page keeps creating Wasm memories. Remove them when the page
  shows no pause as long as a sleep. Bun's engine [has a fix](https://github.com/oven-sh/WebKit/pull/1119).

## Worker termination and shared-page reuse

- **Site.** For applicable process Workers, the broker selects SIGKILL and waits for a running
  guest's unwind report before native termination. An individual stop with live siblings closes
  its exact wait record without adding a wake. After native termination has been attempted for
  every admitted agent and pending admissions have resolved, the owner irreversibly seals the
  group, closes current and retired wait records, and notifies their pending addresses. This
  wake can occur before cleanup completes. [Broker](../packages/waffle/browser/process-broker.ts),
  [group owner](../packages/waffle/group/state.ts), and
  [group lifetime contract](../docs/memory-groups.md#lifetime-and-physical-stop).
- **Evidence.** Reproduced on the Linux PC with Playwright WebKit 27.2, Chromium 156.0.8078.4,
  and Firefox 157.0. Reuse immediately after `Worker.terminate()` let a busy Wasm guest write
  into a sibling's pages on all three engines. The Linux release and Playwright package version
  are unknown for this record. iPhone Simulator Safari 26.5 on iOS 26.5
  (WebContent 8624.2.5.10.4) reproduced the busy writes in 24 of 24 no-gate controls.
  Its terminated untimed sleepers held their Web Lock past the 30-second cap in 3 of 3 runs.
  The matched Linux WebKit sleepers released it in 3 of 3 runs. A Bun 1.4.4 Linux control stopped
  the parked Worker promptly and the next one-count notify reached the live sibling.
  Shipped macOS Safari and physical iPhone scope is unknown for these probes.
  See the [reuse runner](../packages/waffle/tests/running-member-reuse-browser-runner.ts) and
  [broker stop runner](../packages/waffle/tests/stop-order-browser-runner.ts).
- **Separate crash observation.** Terminating a polling guest could crash a Linux WebKit page.
  The broker now allows a guest that polls to unwind first. The iOS 26.5 simulator had no page
  crash in 60 direct polling stops or 120 broker stops. The remaining direct Linux WebKit crash
  after the exit report is an engine bug, a shared-memory grow during the worker's teardown. See the
  [physical stop contract](../docs/memory-groups.md#lifetime-and-physical-stop).
- **Cost.** A non-polling guest can consume the one-second unwind cap. Busy exits remained
  unproved through the 60-second observation cap on Linux WebKit and the iOS simulator,
  withholding pages. On the simulator the guest kept a core busy until the tab closed.
  Group teardown can wake a raw waiter, which must recheck its condition.
- **Removal check.** Test each affected browser with and without the stop-order mitigation.
  Require the page to survive the polling stop. Before removing the teardown-only wake,
  prove actual exit without it, no writes after page reuse, and a live sibling receiving
  its intended notify. Preserve native wake counts and the safety proofs in every case.
  Pages may be reused only after physical stop and cleanup of the exact incarnation and
  either its closed parked-wait record or proof that its thread exited. A failed cleanup
  retains the member's debt.

## Terminated Worker stays alive after a received port's peer closes

- **Site.** Before the broker releases the peer of any port a guest's bootstrap carried (its
  filesystem lane, notification relay registration, network and graphics), it terminates a
  guest Worker that has not claimed its bootstrap, so that Worker never handles it. Each image
  has one shared [claim word](../packages/waffle/core/control/bootstrap-claim.ts). One
  [builder](../packages/waffle/browser/process-broker/bootstrap-claims.ts) produces every
  runtime-owned capability record in the bootstrap and puts the word on each: the process
  transport, the filesystem connection and the identity nested in the transport, the pipe
  registry handle, inherited pipe and pty tokens, and the serialized outcome. User spawn metadata passes through unchanged. Every decoder of those
  (process state, the pipe registry, pipe and pty endpoints, inherited bindings, the
  filesystem client and its sections, and the outcome) compare-and-swaps it to claimed before
  it yields any authority, so `bootstrap()` and custom workers claim alike, and the broker swaps it to retired just
  before that early `terminate()`. Exactly one wins. A claimed Worker already holds its ports
  and keeps its fenced stop, so a guest that runs before its first report reaches the page is
  never terminated inside a section. A retired Worker can claim nothing, so terminating it
  abandons nothing. Its filesystem identity is reaped rather than joined, and a later revoke
  no longer downgrades that reap. Suspension, signal delivery, child exit and the stop fence
  all go through this one check, and the stop path awaits that same `terminate()` and keeps
  its failure accounting. [Worker image](../packages/waffle/browser/process-broker/worker-image.ts)
  and [broker images](../packages/waffle/browser/process-broker/process-images.ts).
- **Why not terminate first always.** A guest Worker enters terminal sections and holds the
  terminal gate inside them. The image fence joins those sections, and nothing releases a
  gate held by a terminated pid, so terminating a running guest could hang the fence or wedge
  the terminal. Filesystem sections recover through reaping; terminal and pipe sections do not.
- **Evidence.** Reproduced on Linux with Playwright 1.64.1 and Firefox 157.0. If a Worker handles
  a message carrying a transferred `MessagePort` after the port's peer closed, `terminate()`
  never completes: the Worker stays in Canceling with an unreleased `MessagePort` WorkerRef and
  keeps running idle GC. A standalone control leaked 20 of 20 Workers; terminating before the
  peer closes, or closing after the Worker reported, leaked none. Through the real broker, a
  signal sent right after start ended the process before its Worker handled the bootstrap, and
  revocation closed the peers first. At `3e3c177f` that left 1 to 11 of 60 to 80 terminated
  guests alive per case; with this rule, none in Chromium, Firefox or WebKit.
  [Fast-exit runner](../packages/waffle/tests/fast-exit-browser-runner.ts).
- **Cost.** None for a guest that starts. A process that ends before its Worker reported stops
  without running its guest, as it would after handling the claimed outcome.
- **Sibling startup.** A posted sibling can still be loading its script when the process stops.
  Firefox 159 reproduced a failed stop when the second script response took 1.35 seconds.
  The one-second guest unwind timer had already expired, so the page ended the Worker before
  it could report its lifetime. Filesystem quiescence and the [thread stop](../packages/waffle/browser/process-broker/threads/launch.ts)
  now share one wait of up to ten seconds for that report. A refused start keeps the owner
  port open until retirement. If the report never arrives, the broker still retires an
  unclaimed bootstrap and keeps the memory charged without proof of exit.
- **Open gap.** We have not reproduced a started Worker still connecting its port through
  a busy page. A message round trip on the port would establish that it had connected before
  the peer closed.
- **Removal check.** Run the fast-exit runner on each engine with `retireUnstarted` disabled.
  Remove it once no engine leaks a terminated guest Worker in repeated loaded runs.

## Shared memory on a port its sender closes at once

- **Site.** The kernel asks the page for shared state (a pipe's shared handle, a synthetic file's
  offset cell) with a numbered request, and the page answers with an `ANSWER_PAGE_REQUEST` on the
  channel it sends every kernel request on, which stays open. No one-shot reply port carries
  shared memory. [Page requests](../packages/waffle/vfs/worker/page-request.ts) and
  [host client](../packages/waffle/vfs/worker/host-client.ts).
- **Evidence.** Reproduced on Linux with Playwright 1.65.2 and Firefox 159.0. A message holding a
  `SharedArrayBuffer`, plain or growable, raises `messageerror` at the receiver when the sender
  calls `close()` on its port in the same task as `postMessage()`, whichever side created the
  channel: 20 of 20 cases. The same message arrives when the port is closed 50 ms later or never,
  and a message without shared memory arrives even with the immediate close. Chromium and WebKit
  deliver every case. When the page answered on a reply port and closed it (`15e3a3446`), a lane
  reading a synthetic file another lane opened never returned in Firefox and passed in Chromium;
  without the close, or with the numbered answer, it passes in Chromium, Firefox and WebKit.
  Scope on macOS Safari, iOS Simulator Safari and physical iPhone is unknown.
  [Kernel relay runner](../packages/waffle/tests/kernel-relay-browser-runner.ts).
- **Cost.** None: each answer is one request on an existing channel instead of a new port.
- **Removal check.** Before shared memory travels on a port its sender closes right after posting,
  run the isolated close-after-post control in Firefox and require the message to arrive, then
  run the kernel relay runner on every engine.

## OPFS sync handle close costs a storage round trip

- **Site.** Closing a volume never closes its OPFS sync access handles one by one: the kernel ends
  the disk after its final commit, the page retires the volume's I/O Worker, and the workspace lock
  and handle reservation are held until that Worker's exit is proven. A stop the page cannot prove
  fails the close with `EIO` and strands the workspace in that realm: no hold of its lock lets go
  until the realm ends ([workspace lock](../packages/waffle/vfs/diskfs/workspace-lock.ts)). Firefox
  may release a stopped Worker's handles a moment after its exit is proven, so removing a volume
  directory or a reclaimed extent waits out `NoModificationAllowedError` within the handoff budget,
  as a sync handle open does. Each retry first checks that Clear site data did not take the
  storage: in Chromium a removal through an older handle would then break the site's OPFS. The
  storage harness changes OPFS files after a dispose through the same wait.
  [OPFS disk](../packages/waffle/vfs/diskfs/opfs-disk.ts),
  [volume open](../packages/waffle/vfs/worker/disk-open.ts) and
  [handoff wait](../packages/waffle/vfs/diskfs/opfs-handoff.ts).
- **Evidence.** Reproduced on Linux with Playwright and Firefox 159.0, profile on a disk-backed
  btrfs volume. Each `FileSystemSyncAccessHandle.close()` in a Worker blocked for 22 to 45 ms
  (median) whether the handle was clean, read, flushed or dirty; 33 closes took 0.75 to 1.4 s. With
  the profile on tmpfs, 33 closes took 3 to 6 ms. Terminating the Worker without closing released
  its lock about 1 ms later, and a new Worker opened all 33 files with no contention, in Chromium
  159, Firefox 159 and WebKit 27.2. Chromium and WebKit closed a handle in under 0.1 ms. Through
  the runtime, `bun run bench:vfs --session dispose` measured a Firefox dispose of a 64 MiB volume
  at 1.4 to 1.6 s with per-handle closes and about 150 ms without. Scope on macOS Safari, iOS
  Simulator Safari and physical iPhone is unknown.
- **Cost.** A successor can meet the stopped Worker's handles for a moment after the lock handoff,
  on Firefox under load. Every Waffle access waits that out within the handoff budget. Proving the
  handles free before releasing the lock would mean opening and closing each file, which is the
  per-handle cost this avoids.
  A storage park still closes its handles one by one, so on Firefox a park pays the same per-handle
  cost. Stopping the I/O Worker at a park was measured and does not help: with 30 handles the park
  answered in 0.5 to 1.2 s instead of 3.5 to 6.0 s, but the origin's next OPFS call, from the same page
  or a successor, then waited 2.5 to 4.8 s. Firefox's parent process does the work either way.
  `FileSystemDataManager::UnlockExclusive` updates the file's usage and ends its tracking, two
  database writes per handle, on the origin's one I/O queue.
- **Removal check.** Before closing handles explicitly at volume close, time 33 closes in a
  Firefox Worker on a disk-backed profile and require each to stay under 1 ms, then run
  `bun run bench:vfs --session dispose --browser firefox` against this revision.

## WebKit compile promises in fresh Workers

Playwright WebKit 2370 left 27 of 15,000 fresh Worker compiles pending in isolation.
The link fixtures count calls to `WebAssembly.compile` and relay `compileStreaming`
without awaiting them. Restore awaits only after the isolated and loaded link runs settle.

## Fixed views of growing Wasm memory

- **Site.** `memoryViews()` attempts `toResizableBuffer()` where allowed. If it is absent
  or throws, the helper reacquires `memory.buffer` and rebuilds views when its identity
  changes. Callers that forbid conversion use the same refresh path by contract.
  [View helper](../packages/waffle/core/memory-views.ts).
- **Evidence.** Compatibility behavior. Bun Worker controls grow real shared Wasm memory
  from another agent and compare fixed views with kept growable ones. The unshared
  `grow(0)` control proves detachment at unchanged length. It covers a different case
  from the [receiving-worker hypothesis in issue 306](https://github.com/waffle-computer/kernel/issues/306).
  The browser versions and OS that lacked conversion or threw are unknown, as is the scope
  of that hypothesis in Waffle. [Kept-view change and results](https://github.com/waffle-computer/kernel/pull/528),
  [view tests](../packages/waffle/tests/memory-views.test.ts), and
  [other-agent growth control](../packages/waffle/tests/fixtures/stable-memory-reader.ts).
- **Cost.** A buffer getter for each fixed read. The cached byte view and DataView also check
  buffer identity and rebuild on change.
- **Removal check.** Retire the optional fallback when all supported engines safely convert
  every conversion-enabled memory shape that Waffle uses. Repeat shared growth across an
  actual receiving Worker and verify new-range access, bounds, and unshared detachment.
  Keep the conversion-forbidden contract and its controls.

## COOP navigation in Playwright WebKit tests

- **Site.** `navigateTestPage()` installs a temporary exact-URL route for the real document.
  The handler falls through to existing handlers and the network. It is test infrastructure.
  [Navigation helper](../packages/waffle/testing/browser-navigation.ts).
- **Evidence.** Reproduced before fixture evaluation on Ubuntu with Playwright 1.64.1,
  WebKit 2370 (27.2). The Ubuntu release is unknown. The fresh-context control recorded
  the provisional page being cancelled before the document request was reported.
  The routed control passed 2,500 navigations.
  Reported as WebKit 325840 with a proposed upstream fix. Actual macOS and iOS Safari scope
  is unknown. [Waffle results](https://github.com/waffle-computer/kernel/pull/374),
  [WebKit report](https://bugs.webkit.org/show_bug.cgi?id=325840), and
  [upstream patch](https://github.com/WebKit/WebKit/pull/75569).
- **Route follow-up.** PR 572 replaced a predicate that made Playwright intercept every
  request. Two hosted bootstrap controls failed while an arrival reply coincided with
  route removal. The exact Playwright failure mechanism remains suspected. The unchanged
  control failed to reproduce it in 275 local runs. The exact-URL route is the Waffle
  correction. See the [route change](https://github.com/waffle-computer/kernel/pull/572).
- **Cost.** One intercepted document request. Playwright temporarily disables HTTP caching
  while the route is installed.
- **Removal check.** Verify that a supported Playwright build contains the upstream
  same-navigation fix. With the route disabled, run the retained fresh-context COOP stress
  control and complete serial suite. Preserve isolation checks, real response and abort
  outcomes, and the missing-arrival control.
  Then remove the WebKit branch of the helper, and replace the check of the admission order with a
  test of the repaired navigation. `browser-navigation-browser-runner.ts` checks the rest.

## Shared memory grows while thread Workers start or stop

- **Site.** `commit_thread_stacks()` in the
  [thread slots conformance program](../packages/waffle/tests/pthread-conformance/slots.c) grows
  the guest heap once, before its first thread, so no round of thread creates or joins grows
  memory. `commitSpare` in the running-member reuse test guards the same engine bug.
- **Evidence.** Reproduced on Linux with Playwright 1.65.2, WebKit 2388 (27.2). The pthread
  conformance step lost its WebKit page (`Target page, context or browser has been closed`), and
  the kernel log showed `WebCore: Worker: segfault at 10` in `libWPEWebKit-2.0.so.1.12.0` at
  offset `0x13ffcd1`, the signature of
  [WebKit bug 330591](https://bugs.webkit.org/show_bug.cgi?id=330591), fixed in 327337@main.
  Without a working pre-commit, `slots` crashed WebKit in 3 of 4 isolated runs; a memory-size trace
  showed the guest memory growing from 2 to 34 pages during the first round, while that round's
  thread Workers started. A first version of the workaround freed a block it never read, which
  Clang removed, so memory did not grow up front. Routing the block through a `volatile` grew
  memory once, to 194 pages, before any thread, and `slots` then ran 8 of 8 isolated runs and
  3 of 3 full conformance runs without a crash. Chromium and Firefox never crashed. Shipped
  macOS Safari and iOS Safari scope is unknown.
- **Cost.** The program's heap starts at its two-round peak. Real programs carry the same
  limitation on affected engines; the [threads guide](../docs/guides/threads-and-fork.md) and
  [shared memory](../docs/shared-memory.md#growing-while-workers-start-or-stop) tell them how to
  grow their heap first.
- **Removal check.** Once Playwright's WebKit includes 327337@main, remove
  `commit_thread_stacks()` and run the pthread conformance step on WebKit at least 10 times on
  4 CPUs. Require no lost page and no Worker segfault in the kernel log, then drop the limitation
  from the guides for the engines that carry the fix.

## A joined abort signal keeps its page

- **Site.** A graphics session ends with its display or when it is revoked. `registerSession` in
  [display eligibility](../packages/waffle/browser/display/eligibility.ts) keeps those two signals
  apart instead of joining them, and a running command listens to both for as long as it runs.
- **Evidence.** Reproduced on Linux with Playwright 1.65.2, WebKit 2388 (27.2), and with WebKit 2413. WebKit keeps a signal from `AbortSignal.any` alive while it has an abort listener and a
  source that still exists, also after its page is gone. The listener reaches the page, the page
  reaches the source, and neither is ever freed. A page with no Waffle code keeps every reload that
  way: one 20 MB array, one joined signal and one listener grow by 20 MB each time, and a plain
  signal does not. Chromium and Firefox free the page. The Waffle OS console kept one whole page
  per reload, about 45 MB. With this one call changed it kept none. Shipped macOS Safari and iOS
  Safari scope is unknown.
- **Rule.** Page code can join signals for a short operation that removes its listener at the end.
  A listener that waits for as long as the page lives belongs on an ordinary signal.
- **Cost.** Two listeners per running command instead of one, removed when it ends.
- **Removal check.** Join the two signals again in a console build and reload it 12 times in one tab
  of a supported WebKit. A heap snapshot after a collection must show no window of an earlier page.
  Bun has the same rule, so `graphics-session-release.test.ts` must pass as well.

## A port that was sent to a Worker

- **Site.** In WebKit the Worker that answers programs with adapters hands each one to its Worker
  over the page, as ordinary Worker messages. Elsewhere it has a `MessagePort` to each of them.
  The page decides once, by `navigator.vendor`, in
  [sent ports](../packages/waffle/kernel/lane/sent-ports.ts), and passes on a
  [named value](../packages/waffle/kernel/lane/handing.ts). In every browser, what a port for an
  adapter's `connect` leaves behind on the page when it is sent is kept until one second after the
  program's Worker has ended.
- **Evidence.** A kernel suite on Linux with WebKit 2413 stood still for good at the end of a
  runtime. A sent port is a new object in the Worker with the same identifier, and the old object
  stays until it is collected. In WebKit its destructor takes the lock of the table of all ports,
  takes a strong reference to the new object to see whether it lives, and drops it with the lock
  held. When the Worker ends in just that moment, this was the last reference, and the new
  object's destructor waits for the lock that its own thread has. The page then stops at its next
  port. A small page that sends eight ports from one Worker to another and ends both at once stood
  still in four of six runs of up to a minute, after 1,419 to 6,355 rounds, with the same stacks.
  With the window in the destructor made 5 ms longer, the suite's case stood still in both runs
  without this rule, and was right 28 of 28 times with it.
  [WebKit bug 334558](https://bugs.webkit.org/show_bug.cgi?id=334558) repaired it in its main
  branch on 2026-12-22. Safari's release branches (7624, 7625 and 7626) did not have that on
  2027-01-01.
- **Rule.** In WebKit, no port between two Workers that may end together. A port from the page to
  a Worker needs the sent object kept until the Worker is gone. Ports that stay in one thread are
  safe.
- **Cost.** Over the page, a start waits for the page's next turn. In WebKit that is no change:
  with a page that computes for 20 of every 25 ms, one start in a waiting Worker took 11 to 12 ms
  both ways. In Chromium it would take 10.2 ms instead of 2.5, and in Firefox 11.6 instead of 3.0
  (medians of 96), so those keep the port. The kept object costs one timer for each program with a
  `connect`.
- **Not covered.** A port that an app or a program sends on itself, such as the one of a local
  socket service, and the ports of audio and media sessions.
- **Removal check.** Every supported Safari has to have the repair of `MessagePort::~MessagePort`,
  which no longer drops a reference to another port with the lock held. Then these go:
  `sent-ports.ts` with `safeHanding` and `outlive`, and `Connected.sent` in `runners.ts`;
  `handing.ts`, the options `handing` and `laneHanding`, `onGiven` with the message `waiting`,
  `Runners.give`, and `taking` and `isForWaiting` in `runner.ts`. `LaneHost.wayTo` becomes part of
  `newRunner` again. The advice to keep a sent port goes from the
  [adapter guide](../docs/guides/program-adapters.md), with `sent` in its example, and from
  [Unix sockets](../docs/unix-sockets.md). The first two cases in `handing-cases.ts` lose their
  exception for WebKit. The `message` listener in `runner.ts` stays, with its two cases: in every
  browser it also keeps the port of a `connect` from an adapter that listens itself.

## Reservation and thread qualification

[Named workload qualification (#284)](https://github.com/waffle-computer/kernel/issues/284) owns broader
workload and device measurements. See the [thread runner](../docs/threads-runtime-runner.md)
and [reservation measurements](reservation-defaults-later.md) for the respective scope.
[Waffle PR 272](https://github.com/waffle-computer/kernel/pull/272) is closed as superseded.
Omitted `sharedMemory` still selects the unbounded default on every engine, with no browser
classification or startup probe.
