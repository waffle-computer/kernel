# 013. Workspace presence and parking

## Status

Accepted. Extends [ADR 002](002-page-owns-one-runtime.md) and [ADR 011](011-opfs-workspaces.md).

## Context

A runtime that owns a persistent workspace holds its Web Lock and, through its OPFS I/O Worker,
synchronous access handles on the volume's files. iOS freezes a hidden page and its workers almost
at once, and touch-only Android does the same after a while. A frozen owner cannot answer a
`requestTakeover` (an API since removed, see [Parking](#parking)), and it keeps the lock and the handles, so every other tab waits behind it until
the page is discarded. Asynchronous work in `pagehide` does not reliably finish on Safari, so the
owner must let go while it is still running, not on its way out.

Letting go cannot cost the page its processes, which live in kernel memory. It also cannot cost
correctness when the page comes back: another tab may have written the workspace in between, and
the returning owner's open files can pin revisions whose blocks are free under the latest root.

Several tabs of one app can open the same workspace, and only one runtime can own it. A tab that
opens it with `onBusy: "wait"` waits without knowing whether the owner is starting, running or
frozen, and two visible tabs that start together race for the lock with no rule for which one
yields.

## Decision

### Parking

A hidden page parks its workspaces when its policy says so (`workspaceOwnership.park`): `"auto"`
parks on engines that freeze hidden pages, detected by feature (`-webkit-touch-callout`, then
`(any-hover: none)`), never by user agent. Every policy tries to park on entry to the back/forward
cache. Waffle never parks on the Page Lifecycle `freeze` event, which fires too late to do I/O.

A park is the commit path a retiring volume takes, without retiring it. Each volume gets one turn
on its commit chain: wait for the barrier, commit if dirty, and close the disk gate, so later
requests wait at the gate and no collection starts. Within a 1.5-second budget every volume of the
runtime reaches that point or every gate reopens with nothing lost. Then each I/O Worker detaches:
it flushes the extents it touched and closes its handles, `meta` last. Only then are the workspace
locks released. The runtime's status stays `"ready"` with `parked` set.

A volume can be busy for longer than the budget, for example while it collects garbage after an
install. The budget bounds how long requests may wait at a closed gate, not the park: the kernel
lets guests run for 250 ms, commits with no gate closed for as long as that takes, and tries again,
until an attempt succeeds, the page returns, or the filesystem shuts down or loses its storage. An
attempt waits for a workspace mount under way, so the new volume parks with the others. A park that
cannot succeed, with no volume to park or with one that has faulted, ends at once.

A workspace can be unmounted while a park or a reattach is under way. It then leaves through its own
close, which stops its I/O Worker before its lock goes, and the other volumes carry on. The reattach
never asks for the lock of an unmounted volume, and lets go at once of one it was already taking. So
the workspace can be opened elsewhere or removed once the unmount is done. A fault of its I/O Worker
while it closes costs the others nothing. Only a volume that is still mounted, or one that lost its
storage while mounted, can cost the runtime its workspaces.

A park past `DETACH` waits for the close of a volume unmounted meanwhile, so `parked` means no lock is
held. That close never ends by itself if the browser refuses to stop the I/O Worker, so a page that
returns, or a disposal, ends the wait. The unmounted volume then keeps its lock until the page has
stopped its Worker.

The kernel owns the retry because it knows when the commit chain and the mounts are free, and
because its timers keep their rate: Chromium runs a hidden page's 100 ms timer once a second, and a
dedicated Worker's timer on time. The page asks once and hears one answer, so observers are told
about a park once, after it is true. Linux splits the work the same way. `freeze_super()` waits
without a limit for writers to leave and then syncs, and undoes the freeze when that fails.
`try_to_freeze_tasks()` asks tasks again and again until all have stopped or a wakeup cancels it.
Unlike suspend, a park has no overall limit, because giving up would leave the workspace held for as
long as the page stays hidden.

Each owner proves exclusive use with a 16-byte random open-intent token in `meta`, written and
flushed before its first change to the volume, as ext4's multi-mount protection writes a fresh
sequence before touching the filesystem. Opening a volume only reads the token, so a reader that
changed nothing leaves it alone, and a read-only volume never writes it. A parked writable volume
stamps its token at detach.

When the page becomes visible, the kernel takes each lock back without waiting, reopens each
volume without creating it, and compares tokens. It resumes in place only when every volume still
holds the token it left. Otherwise the runtime has lost its workspaces: waiting requests fail
`OWNER_LOST`, each volume closes and releases its lock only once its I/O Worker is done with
the files, all before the page hears, and
`filesystem.onOwnershipLost` reports `superseded` (a held lock, a removed workspace or a foreign
token), `storage-lost` (the volume is gone) or `fault`. The page then boots a new runtime from
storage. Disposing a parked runtime fails the waiting requests with `ECANCELED` and keeps what
the park committed; work applied in memory since then is dropped, as a crash would drop it.
Disposal that begins during a reattach owns the outcome: the volumes stay parked, and a late
answer neither resumes them nor reports a loss.

Removed on 2026-12-17: this record also ordered a park against a takeover, where one page asked
another through `requestTakeover` to give up its workspace. A runtime answering a request did not
park, and a park that had not released its locks gave way to one. That API is gone, along with its
`onReleaseRequest` handler. Presence gives a workspace one leader that the other pages follow, and
parking frees a hidden owner's workspace without being asked, so nothing used it any more. An
owner without a handler also granted every request, which let any page of the origin end another
page's session.

One page-wide controller is the only listener for `visibilitychange`, `pagehide` and `pageshow`.
A filesystem that registers on a page already hidden counts as hidden at once. The controller
runs each change through every persistent filesystem in arrival order, and the kernel runs one
park or reattach at a time, so a quick hidden-visible pair cancels a park that has not detached.
The controller loads only for a persistent root, and the park code only on the first park.

### Presence

`joinWorkspace(id, { start })` from `@waffle-os/runtime/workspaces` makes a page one member of the
workspace's presence. The leader is the page whose runtime holds the workspace lock. There is no
separate election lock. Pages talk on the `BroadcastChannel` `waffle-presence:<id>` with two
messages, `probe` and `here`, and each message carries the protocol revision.

- A joining page posts `probe` and asks `navigator.locks.query()` who holds the workspace lock and
  the leader liveness lock. If nobody does, nobody runs the workspace and a visible page starts at
  once. If either is held, or the query fails, the page listens for 250 ms for `here` and starts if
  it hears none. Starting means calling `start`, which creates its runtime with `onBusy: "wait"` and
  the `signal` presence passes. A hidden page waits until it is shown, so a background tab never
  takes the workspace.
- The query only decides when to start. It takes no lock, so it cannot disturb an owner or a page
  waiting in line, and its answer may be stale: a page that starts on a wrong answer waits on the
  workspace lock like any other and yields to the first `here`. An answer that arrives after a
  `here`, the end of the window, another join or `leave()` does nothing. A shared hold of the
  liveness lock does not count, since that is a follower learning that its leader is gone.
- A page that has started and then hears `here` stops asking and waits the window on every later
  join. Chromium gives a page opened after the site's data was cleared a lock manager of its own,
  where the old leader's locks never show; without this, each join would cost an aborted start.
- A page leads from the moment its runtime holds the workspace lock (`LockAcquired`). It then
  takes the leader liveness lock `waffle-leader-<id>` exclusively and announces `here`: at once,
  again when the runtime is ready, and in answer to every `probe`. Only a page whose runtime holds
  storage announces.
- A starting page that hears `here` before its runtime holds storage aborts the start and follows.
  Two visible pages that join a cold workspace together race once for the lock, the loser pays one
  aborted start, and nothing is queued that could hand leadership back and forth.
- A follower requests the liveness lock in shared mode. The grant means the leader page closed,
  crashed or was suspended. The follower releases it at once and joins again, and the first
  visible page that finds no leader starts and boots from disk. The old leader's processes are
  gone. Its durable writes are not.
- A start that waits 5 seconds on held storage without hearing `here` reports
  `wait: "suspended-leader"`, since a frozen page keeps the lock its Worker holds. The page keeps
  waiting and leads once the storage frees.
- WebKit drops a suspended page's own Web Locks but keeps its Workers' locks. A leader whose
  liveness lock is dropped while its runtime still holds storage takes the lock back and
  announces again, so pages that started meanwhile yield. Its lease does not end. A desktop
  browser freezes a hidden page with its locks intact, and the page may miss probes while frozen,
  so a leader says `here` again whenever it is shown.
- The leader holds the liveness lock and says `here` only while its runtime holds storage. A
  liveness request the browser refuses with `AbortError` is retried after a delay that doubles
  from 50 ms, six times in a row at most; then presence ends with `EIO`.
- Presence hears storage changes from the page lifecycle controller after the filesystem has made
  them. A parked leader releases its liveness lock after its storage, so a visible follower can
  take over, and a leader that resumes in place takes the lock back. A runtime that loses its
  workspaces as `superseded` or `storage-lost` is disposed and the page joins again: it follows
  whoever replaced it, or boots from disk. A `fault`, a failed start and `leave()` end presence.
  A start the lifecycle controller abandons because the page hid joins again instead, and a start
  is not run while the page is hidden. `leave()` settles once every runtime this page started is
  disposed and every lock request it made is released or withdrawn.
- A page that hears `here` from another revision follows with `wait: "other-version"` and does not
  start while that leader lives. Revisions are not negotiated.

Presence loads only in apps that import `joinWorkspace`.

### Followers' views

A follower borrows a view of the leader's runtime instead of starting its own. Pages share no
memory, so the view carries the leader's shared terminals and a small published state, never a
filesystem port.

- A follower attaches while the leader's runtime is ready and its own page is visible. It opens
  the channel `waffle-view:<rev>:<id>:<viewerId>` for a fresh view id, takes the viewer liveness
  lock `waffle-viewer-<id>-<viewerId>` exclusively, and only then posts `ready` on the presence
  channel, naming the leader. The leader sends nothing on the view channel before that `ready`.
- The leader serves views per lease with `lease.serve(grants)`. A view that says `ready` earlier
  waits for it. The leader requests each viewer's liveness lock; a grant means the follower's page
  closed, and that view is revoked. A follower whose page lives but whose lock the browser
  dropped notices and attaches a new view. Parking, loss of the workspaces and `leave()` revoke
  every view of the lease, before its signal aborts.
- The view messages share the presence revision: the `ready` that starts a view travels on the
  presence channel, and the view channel's name carries the revision both pages agreed on.
- The same protocol serves `createViewPort` views in the leader's own page, and one registry ends
  either kind. Ending a port view also revokes the kernel's filesystem view behind it. Each copy
  of a terminal a view is sent carries a generation, and what a viewer says names it, so a
  message in flight for a copy the leader replaced or removed is dropped instead of breaking the
  protocol. A message naming a copy never sent revokes the view. Output flows within a per-terminal window equal to the scrollback (64 KiB by
  default). A view that falls behind gets one framed reset once it has drained: `ESC c` and the
  scrollback from its first line feed. Input is bounded to 16 KiB unacknowledged per terminal.
  The terminal's reader never waits on a view.
- `shareTerminal` alone decides the terminal's size: attaching never resizes it, and the party
  that typed last wins.

`shareTerminal` loads with `@waffle-os/runtime/workspaces`. The view protocol, the registry, the
client and the follower views load only when a page first connects or issues a view port, when a
leader first serves, publishes or hears `ready`, or when a follower first attaches.

## Alternatives considered

- **Always wait the window for `here`.** This was the first version. It added 250 ms to every start
  of a page with no other page open, the usual case.
- **Take a lock to learn whether it is free**, with `ifAvailable`. A page testing the workspace lock
  could make another page's start find it held, and a shared test of the liveness lock could delay
  the leader that is taking it.
- **Release in `pagehide`.** Safari does not finish asynchronous work there, and a synchronous spin
  can close only clean volumes.
- **Retry from the page.** It would need the kernel to explain why a park failed, and a hidden
  page's timers are slowed or stopped.
- **Raise the budget.** Requests would wait longer at closed gates, and a longer commit would still
  end the park for good.
- **Park on `freeze`.** The event fires just before task queues stop, with no time for I/O.
- **Trust the volume on return, or compare sizes and modification times.** Neither catches a
  writer that left the same sizes, nor blocks a returning owner's pinned revisions now freed by
  someone else. Linux `thaw_super()` trusts the device because nothing else can mount it; gVisor's
  restore revalidates and refuses on change, which is the model here, with an exact token.
- **Commit on every open, or a superblock witness.** Every reader would write, so read-only and
  forced read-only volumes could not stay byte-identical.
- **Steal storage from a frozen owner.** A frozen page may still hold live handles, and two
  writers would corrupt the volume.
- **Refuse I/O while parked**, as SQLite's `opfs-sahpool` `pauseVfs` does. Processes kept in
  memory would see spurious errors for work that only has to wait.
- **An election lock held for the page's life**, as PGlite's multi-tab worker and
  `broadcast-channel`'s `LeaderElectionWebLock` do. The elected tab is not the tab that holds
  storage: a tab elected while a frozen owner's Worker still holds the workspace would claim to
  lead with no runtime, and WebKit dropping a suspended page's locks would move leadership while
  the old runtime still owns the workspace.
- **Queue every start on the workspace lock.** A page waiting in line leads as soon as the page
  before it goes, even when a visible tab has already taken over, so leadership could bounce
  between tabs. Followers here wait on the liveness lock and join again instead.
- **Buffer each follower's output without bound, or block the reader on the slowest follower.**
  The first lets a hidden or stalled follower grow the leader's memory; the second freezes the
  leader's own screen behind it. tmux and mosh drop what a slow client cannot take and redraw;
  the reset here does the same without knowing the screen.
- **Splice the scrollback onto a follower's old screen.** A cut can land inside a character or an
  escape sequence. A full reset before the snapshot starts every resync from a clean screen.
- **One view channel per workspace.** Every follower would receive every other follower's output.
- **A channel per protocol revision.** Pages on different revisions would not hear each other, and
  a newer page would start and wait behind the older leader without saying why.

## Consequences

- Another tab can open a workspace whose owner is hidden on iOS or touch-only Android, and the
  owner resumes in place when nobody wrote meanwhile.
- A returning owner that was superseded loses its in-memory processes and must boot again.
- Parking commits on every hide. A workspace busy with its own work parks once that work leaves
  room. On iOS a page frozen before then still holds the workspace.
- A park also waits for a workspace mount under way, and that mount can be waiting for a lock
  another owner holds. Until that owner lets go, the hidden page keeps its other workspaces. Two
  hidden pages that each wait for a workspace the other holds never park.
- Firefox records each closed handle in a database on disk, so there a park takes tens of
  milliseconds for every open handle. Stopping the I/O Worker instead does not save that time: the
  next owner waits for the same work.
- `meta` gains a 16-byte record after its superblocks; older volumes gain it on their first change.
- With presence, a second tab follows the first instead of failing `WORKSPACE_BUSY`, and boots the
  workspace from disk when the first closes. The first tab's running processes do not move.
- A desktop leader that the browser freezes keeps the workspace until it thaws or closes, and
  other tabs report `suspended-leader` meanwhile.
- Followers see and type into the leader's terminals. A slow follower loses the output it could
  not keep up with and sees the recent scrollback instead, and the leader's screen never waits
  for it.
