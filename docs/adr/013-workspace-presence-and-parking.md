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

A park is the commit path a retiring volume takes, without retiring it. Each volume gets one turn on
its commit chain: wait for the barrier, commit if dirty, and close the disk gate, so later requests
wait at the gate and no collection starts. Within a 1.5-second budget every volume of the runtime
reaches that point or every gate reopens with nothing lost. Then each I/O Worker detaches: it checks
that the volume's storage is still its own, flushes the extents it touched and closes its handles,
`meta` last. The check comes first because in a Chromium profile on disk, closing a handle after the
site's data was cleared never returns. Only then are the workspace locks released. The runtime's
status stays `"ready"` with `parked` set.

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

A park past `DETACH` waits for the close of a volume unmounted meanwhile, so `parked` means that the
park's volumes hold no lock. A volume whose close began before the park is not among them, and can
keep its lock for a moment after the page reports `parked`. Its handles are never open without that
lock. The close of a volume unmounted during the park never ends by itself if the browser refuses to
stop the I/O Worker, so a page that returns, or a disposal, ends the wait. The unmounted volume then
keeps its lock until the page has stopped its Worker.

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

When the page becomes visible, the kernel takes each lock back without waiting, reopens each volume
without creating it, and compares tokens. It resumes in place only when every volume still holds the
token it left. Otherwise the runtime has lost its workspaces: waiting requests fail `OWNER_LOST`,
each volume closes and releases its lock only once its I/O Worker is done with the files, all before
the page hears, and `filesystem.onOwnershipLost` reports `superseded` (a held lock, a removed
workspace or a foreign token), `storage-lost` (the volume is gone) or `fault`. After `superseded`
the page boots a new runtime from storage; after `storage-lost` it needs a reload first (see [After
the site's data is cleared](#after-the-sites-data-is-cleared)). Disposing a parked runtime fails the
waiting requests with `ECANCELED` and keeps what the park committed; work applied in memory since
then is dropped, as a crash would drop it. Disposal that begins during a reattach owns the outcome:
the volumes stay parked, and a late answer neither resumes them nor reports a loss.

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

Changed on 2026-12-24, with the kernel that replaces the one this record was written for: only the
workspace's own lock says who leads. The disk Worker holds it, and the browser gives it back however a
page ends, so there is no second lock for the leader, and presence no longer ends with `EIO` when a
browser refuses one. These rules replace those below about the liveness lock, the mark in
`localStorage`, the messages `intact`, `lost` and `ending`, and the wait `"old-page"`:

- `here` tells a page whom it follows. It names the leader's runtime, and `navigator.locks.query()` says
  whether that one's disk Worker has the workspace lock. So a late message from the last leader, or one
  from a page whose locks a clear split off, starts nothing, stops nothing and brings no follower back.
  Only the leader that a page follows already is believed without that look. A page that leads or has parked
  leaves such a message aside and doesn't look, because the look costs other pages their place in Chromium's
  back/forward cache, as described below.
- Only disk Workers wait for the workspace lock. A browser also grants a lock to a page that is busy or
  frozen, and as long as that page doesn't answer, nobody else could have the workspace. So a disk Worker
  holds two more locks while it has the workspace: `owner:` and the workspace's name, and `turn:` and a new
  random name each time.
- A page that joins asks for the `owner:` lock with `ifAvailable`, in shared mode. A disk Worker doesn't wait
  for that one before it opens the files, so a page that is busy with the answer keeps nobody out. Two pages
  that ask at the same moment may both start. One of them gets the workspace and leads, and the other follows
  it. `navigator.locks.query()` would tell the same, but it makes Chromium drop every page of the site that
  holds a lock from its back/forward cache, and the programs of those pages with them.
- Followers wait for the `turn:` lock and for the lock that the disk Worker holds as long as it lives, both in
  shared mode, and look again once they have one of them. When they have it doesn't matter to anybody else,
  because neither name is ever used again. A follower waits only while it is visible. One that is seen again
  waits for the same names, and asks nothing before that. When the wait is over it asks `query()` only if
  somebody has the workspace.
- A page takes the workspace lock away from its own disk Worker when that one doesn't end. The browser can
  still end the Worker between the page's look and that request, and then the request hits the next owner.
  So a page holds `taking:` and the workspace's name while it looks and takes. A disk Worker that has just got
  the workspace waits for that lock, for a second at most, before it opens a file. If its lock was taken by
  then, it gets in line again.
- A disk Worker calls its file closed only when others can have the workspace lock, and a page doesn't wait for
  the end of such a Worker. For any other it waits until that Worker's own lock is free, and asks `query()` only
  if the browser hasn't ended the Worker after a second.
- Whoever only waits for somebody's end asks for that one's lock in shared mode. A page that the browser stops
  as it gets such a lock then keeps nobody else waiting. So a shared lock says nothing about who somebody is.
- Chromium can stop the page just as it has taken the workspace lock, and then the page keeps that lock. So the
  page leaves `owner:` with its disk Worker. The next disk Worker gets `owner:` when the old one is gone. If it
  still has no workspace half a second later, it asks `query()` who has. A holder without a disk Worker's own
  lock is such a page, and the workspace is taken away from it. If that page's disk Worker never ends either,
  the others wait until somebody looks at the page or closes it. Chromium can do that after a clear if it has
  also stopped the page, or if the page has no working IndexedDB. A start that waits for less than that half
  second, as with the default `onBusy: "error"`, doesn't look, and still fails with `WORKSPACE_BUSY`.
- A page can be closed or reloaded before it has taken the lock from its own disk Worker. After a clear Chromium can leave
  that Worker in the call that closes its file, with all its locks. So a disk Worker also holds `file:` and the name of the
  file that it has opened. Whoever waits takes the workspace lock, under `taking:` like a page, only when that file is gone from
  the site's folder. A file goes only with a clear or with `eraseCorrupt` and its name never comes back, so what the old Worker
  still writes was lost before and reaches no later file. While the file is there the Worker may be in its last save. When the
  browser doesn't answer within two seconds the file counts as there. The page's own lock only says when to look: as long as that
  page lives it frees the workspace itself. That lock proves nothing, because WebKit drops the locks of a page that it suspends.
- To learn the owner's file, a disk Worker in line has to ask `query()`, which costs the site its kept pages and an owner that is
  just being left its last save. So it first looks into the site's folder, after half a second and then every three seconds, and
  asks only when the workspace has no file there. The same goes for a start that is about to fail with `WORKSPACE_BUSY`.
  In a new workspace, an owner that needs longer than that half second from its lock to its first file is still asked for. It has
  nothing to save yet, but the site can lose its kept pages. Only a very slow disk takes that long.
- Three such waits have no end yet. A tab that already follows waits for the `turn:` and the life lock of its leader. If the leader's
  page is closed after a clear, its Worker never ends and no new page starts, that tab waits until it is loaded again.
  A start that a clear meets between two steps can leave its own empty file and its Worker behind. Its file is there, so nobody takes
  the workspace from it. And a tab to which Chromium gave other locks after the clear can have made a file, although the old Worker
  still has the workspace lock that the others share. They wait until their page is loaded again, and then get those other locks too.
- Chromium can also stop a page that it keeps for its back/forward cache in the middle of one long write. Then the
  disk Worker keeps the workspace lock. Chromium ends such a page once somebody asks for a lock that it has, but
  not for those who asked before. So a page that couldn't give the workspace back in time takes `stopped:` and the
  workspace's name, in shared mode, at the `freeze` event. Whoever waits for the workspace asks for that lock every
  3 seconds, with `ifAvailable` and in exclusive mode. Asking for the workspace's own locks instead could end a page
  during its last save, because Chromium counts a page as kept a moment before that page hears that it is left.
- When Chromium ends a page for such a question, it gives the lock in question to nobody who waited before, until
  somebody leaves the line. The page's other locks go to the next in line as usual. So nobody waits for `stopped:`,
  and a disk Worker asks for `owner:` before it gets in line for the workspace, with no other request right before.
- A page that joins and a disk Worker that starts still ask for `owner:`. If the leader is just being left for
  another site, that ends it during its last save. So a page notes what is unsaved right after it has asked for
  that save, and not only after it, and the next leader tells what is lost. A page whose disk Worker ends in that
  save keeps its note, unless its app has heard that the workspace is lost. A page that is ended before the note is
  written still loses its last changes without a word.
- A page no longer listens for 1 second before the first start, nor waits for a page from before a
  clear. Each volume made after a clear has a new file name, which an old page doesn't know, and a
  leader ends its disk Worker as soon as it notices the clear. The leader and that Worker keep a small
  IndexedDB database open for that, whose connections browsers close at a clear.
- One case got worse for Chromium before version 161. If the old leader is frozen or busy during the
  clear, the browser deletes the new page's files once the old page closes its own. The second of
  listening caught this for pages whose tasks were shorter than half a second. Now the new page
  reports `storage-lost`, as it did for longer tasks.

The rest of this section describes the first version.

`joinWorkspace(id, { start })` from `@waffle-os/runtime/workspaces` makes a page one member of the
workspace's presence. The leader is the page whose runtime holds the workspace lock. There is no
separate election lock. Pages talk on the `BroadcastChannel` `waffle-presence:<id>`, mostly with
`probe` and `here`, and each message carries the protocol revision.

- A joining page posts `probe` and asks `navigator.locks.query()` who holds the workspace lock and
  the leader liveness lock. If either is held, or the query fails, the page listens for 250 ms for
  `here`. Once nobody holds them, or the window ends in silence, a visible page starts at once if a
  page is known to have led the workspace since the site's data was last cleared. If not, it starts
  only after 1 second from its probe without a `here` (see [After the site's data is
  cleared](#after-the-sites-data-is-cleared)). Starting means calling `start`, which creates its
  runtime with `onBusy: "wait"` and the `signal` presence passes. A hidden page waits until it is
  shown, so a background tab never takes the workspace.
- The query only decides when to start. It takes no lock, so it cannot disturb an owner or a page
  waiting in line, and its answer may be stale: a page that starts on a wrong answer waits on the
  workspace lock like any other and yields to the first `here`. An answer that arrives after a
  `here`, the end of the window, another join or `leave()` does nothing. A shared hold of the
  liveness lock does not count, since that is a follower learning that its leader is gone.
- A page leads from the moment its runtime holds the workspace lock (`LockAcquired`). It then
  takes the leader liveness lock `waffle-leader-<id>` exclusively and announces `here`: at once,
  again when the runtime is ready, and in answer to every `probe`. Only a page whose runtime holds
  storage announces.
- A starting page that hears `here` before its runtime holds storage aborts the start and follows.
  Two visible pages that join a cold workspace together race once for the lock, the loser pays one
  aborted start, and nothing is queued that could hand leadership back and forth. Before it follows,
  the page asks whether the liveness lock is held right now, with a shared `ifAvailable` request: a
  leader that says `here` holds it, so a free lock means the speaker's locks are not this page's, and
  that page is not followed. Leaders go on talking during that request, as when a runtime becomes
  ready or another page takes over. Only the last non-ending announcement the page heard decides whom
  it follows and whether that leader is ready, in whatever order the requests are answered.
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
- The leader holds the liveness lock and says `here` only while its runtime holds storage. A page
  whose runtime ended says `here` with phase `ending` until its Workers are proven stopped, which
  no page follows. A
  liveness request the browser refuses with `AbortError` is retried after a delay that doubles
  from 50 ms, six times in a row at most; then presence ends with `EIO`.
- Presence hears storage changes from the page lifecycle controller after the filesystem has made
  them. A parked leader releases its liveness lock after its storage, so a visible follower can
  take over, and a leader that resumes in place takes the lock back. A runtime that loses its
  workspaces as `superseded` is disposed and the page joins again: it follows whoever replaced it,
  or boots from disk. `storage-lost`, a `fault`, a failed start and `leave()` end presence.
  A start the lifecycle controller abandons because the page hid joins again instead, and a start
  is not run while the page is hidden. `leave()` settles once every runtime this page started is
  disposed and every lock request it made is released or withdrawn.
- A page that hears `here` from another revision follows with `wait: "other-version"` and does not
  start while that leader lives. Revisions are not negotiated.

Presence loads only in apps that import `joinWorkspace`.

### After the site's data is cleared

Chromium splits the site in two when its data is cleared while a page is open. Pages opened later,
and Workers started later by any page, get a new lock manager and an empty OPFS. Pages from before
keep the old locks, and their open sync access handles keep reaching the deleted files. Both sides
still hear each other on a `BroadcastChannel`. Neither side's locks keep the other from leading, and
two owners are not harmless. In a profile on disk, Chromium deletes every file of the site's new
OPFS, even files that are open, and reports nothing, when an old page's last open handle closes, or
when an old page with open handles reads one of its files by name. So a page from before the clear
has to close its files before a new page writes anything.

- A page that leads a workspace remembers it in `localStorage`, under `waffle-presence-led:<id>`,
  once its runtime is ready. Clearing the site's data removes that mark, so while it is there, no
  page from before a clear can hold the workspace's files.
- Without the mark, a page listens for 1 second from its probe before it starts. A live page answers
  a message once its current task ends: one task late in Chromium and WebKit and two in Firefox,
  measured with tasks of 0.2 and 1 second. One second hears every page whose tasks stay under half
  a second, and costs only the first start of a workspace, or the first after a clear. Two pages
  opening a new workspace together both wait, both start, and the workspace lock picks one. With the
  mark, a page starts at once. A page that cannot use `localStorage` waits on every start.
- A leader checks its storage whenever it hears `probe` and whenever it is shown, by reading
  `meta` by name as every checkpoint does. In a page from before the clear `meta` is gone: the
  runtime ends on the usual `storage-lost` path, and the page says `lost`. That read is one of the
  calls that make Chromium delete the new files, and it costs nothing here because the new page has
  written nothing yet. A check that fails for another reason proves nothing, and the runtime goes on.
- A page says `here` as `ending` from the moment its runtime ends until every Worker that could
  hold the workspace's files is proven stopped, even if the app's start has not answered with that
  runtime yet. Losing storage terminates the I/O Worker instead of
  closing its handles, and disposal waits for proof that the Worker exited. This holds however the
  runtime ended: lost storage, `leave()`, or a failed start. A start still under way when the
  storage is lost is aborted. A disposal that fails has no proof, so the page answers until it
  closes.
- A joining or starting page that hears `here` from a page whose liveness lock it cannot see, and
  finds no mark, aborts its start and waits with `wait: "old-page"`. It asks again 1
  second after each answer and starts once that page has been silent for 5 seconds, the time after
  which a silent page counts as suspended. Silence counts only after a question: the last 4 seconds
  begin when it is sent, so a page whose own main thread stalled still asks and listens before it
  starts. Nor does it start with an answer unread. When its time is up, here and after the first
  second, it sends itself a last `probe` on the same channel, and starts once that has arrived. The wait shows until the start begins, so the app can ask the user
  to close the site's other tabs for as long as it matters. With
  the mark, such a `here` is ignored: waiting would not save files already written since the clear.
- A leader answers a `probe` at once and then checks its storage. It says `intact` only once it has
  read every volume and each is still its own. A check that could not read, as while the leader parks,
  says nothing. A page that ever heard a leader say `intact` and now hears it say `lost` is from before the
  clear as well, whether the message or the grant of that leader's liveness lock comes first. Its
  presence ends without a start. Where old and new pages share their locks, as in Firefox and WebKit, a
  page opened after the clear can follow the old leader for a moment. It usually heard no `intact`, so it
  waits for that leader's locks and starts. An old page that never heard one starts too, on the new
  storage. After a clear that split the locks, its new Workers compete with new pages for the same
  workspace lock, and its presence ends with a request to reload once the page's own lock query does
  not show them.
- A start launched before the clear may still wait for the workspace lock. If the clear split the locks,
  it gets the old lock when the old leader goes, while a new page holds the new one. That lock would
  keep nobody out, although the start would open the new files. So every kernel Worker looks for
  the site's OPFS root before it requests its first Web Lock. One that starts by mounting a disk also
  waits for the answer. Its root is then never newer than its locks, and a clear between the two can
  only make it refuse a start that was safe. The wait costs nothing measurable, as the mount needs the
  root anyway. A kernel without a disk does not wait, since the first lookup can take Firefox a second,
  but it looks too, because a disk can be mounted later. Until the root is found, each mount asks again.
  Once found it is never replaced, and the Worker opens a workspace in no other root:
  - Before it asks for the workspace lock, the kernel reads the workspace catalog, and compares the root
    it reads through. If it is another one, the start ends with `storage-lost`. Otherwise it could take a
    catalog that a new page is just making for a damaged one, since they may not share the catalog lock.
  - Holding the workspace lock, the kernel reads the catalog again through the present root and
    compares that root first. If it is another one, the kernel opens nothing, lets the lock go and
    reports `storage-lost`, before its page leads. The next start in that queue does the same.
  - One catalog read has no root to compare. For a workspace from the catalog, the page makes sure that
    the workspace is fully published while the kernel holds the lock. A clear right then ends the start
    with `ENOENT` or `EIO`, not with a request to reload. Nothing is opened, and a reload helps.
  - `OPEN` carries the noted root to the I/O Worker, which compares it with the root it is about to use.
    Every handle the volume ever holds is found through that one root, so a clear can fall before or
    after the comparison, but not between the root that was compared and the root that is used. A clear
    before it ends the start with `storage-lost`. The page leads for a moment then, since it leads from
    the grant of the workspace lock, and ends like any leader whose storage is gone. A clear after it
    leaves the volume with handles from before the clear, which the storage checks find. An open that fails
    compares its root once more, so a clear that broke it is reported as one. A volume that
    comes back from a park sends the same root again.

  Only a comparison that answers `false` proves another root. WebKit 27.2 answers `InvalidStateError`
  for every handle from before its network process restarted, although nothing was cleared, and for
  one sent to another Worker before a clear. Then the open goes on. WebKit keeps the site's Web Locks
  through both, so the workspace lock still keeps newer pages out, and every handle the volume uses
  comes from the present root. Chromium, whose locks a clear can split, gives this error only in a Worker
  that is being destroyed. After a clear it answers `false`, and a comparison that fails in any other
  way fails the open.

  This needs no message, so it holds too when the old leader found the loss before it ever said
  `intact`, closed without a word, or runs another version. Two results are weaker or stricter than
  the rule needs. If the lookup before the first lock failed, or the kernel started without a disk, a
  clear between that lock and the first answer goes unnoticed. The new files are then opened under the
  old locks. `meta` still has one writer, so nobody writes beside another owner, but a new page can wait
  for `meta` until its start fails. And WebKit keeps the locks when the site's data is cleared, but gives
  the site another root if it had any files. The kernel's own handle then answers `false`, as after a split, so
  there too a start that waited for the lock ends with a request to reload, although it could have led.
  One that was already checked under the lock goes on, on the new storage. Firefox and a Chromium clear of the
  files alone keep both, and the start goes on.

- A parked leader holds no handles, so a new page leads after the quiet second, and the old page's
  return leaves the new files alone. Its reattach finds the other root and ends the page. If the page
  never learned its root, the reattach would wait for files the new leader keeps open, so a page shown
  while parked also sends `probe` with an id, and a leader's `here` names the probe it
  answers. If the leader's lock does not show once its answer is there, the page asks again with a
  new id, and if that is answered too and the lock still does not show, the parked page's presence
  ends. One answer is not enough: the leader may have closed, parked or been
  suspended right after it. Nor is any `here` without the id: messages wait while a page is stalled,
  so a page shown again can hear everything a leader said that is long gone. Such a `here` makes the
  page start over. Every leader sends one when it takes its lock, and it may not have heard the
  question before. So both answers come from one leader that held its lock throughout.
- `storage-lost` ends presence for the whole document, with an `OWNER_LOST` error that asks for a
  reload, and a later `joinWorkspace` in it ends the same way. A runtime started there would get
  Workers whose lifetime locks the page cannot see, and the page's liveness lock would tell the new
  pages nothing. The rule is the same in every browser: the loss cannot say which locks the page has.

No message authorizes a start, so a joining page matches no answer to its request: a replayed or
late `here` can only make it wait longer. Ending a parked page cannot be taken back, so only there
an answer has to name the question.

This leaves cases open. An old leader that is frozen, or busy with tasks longer than about half
a second, is not heard in time. The new page leads then, and when the old page comes back or closes,
Chromium deletes what the new one has saved. The new leader reports `storage-lost` at its next save.
No message can tell a frozen page from a closed one, and waiting forever would leave the workspace
closed after an ordinary crash. A page whose runtime becomes ready just after a clear, before it
notices, also leaves a mark behind it. A page whose stop is never proven keeps new pages waiting until it
closes.

Followers can mix an old and a new leader up while the old one is frozen or just back, because the liveness lock
shows that a leader holds it and not which one: an old follower may view the new leader, and a new
follower may hear the old leader last. They hold no files, and end with a request to reload.

A page opened right after a clear can ask for a reload it does not need. An old leader that was busy
during the clear may only then send the `intact` of a check from before it. The new page counts it,
and takes itself for an old one when that leader says `lost`. A reload helps, and nothing is lost.

A leader that answers and then closes before any page has left the mark looks like a page from
before a clear. Another page that joins the workspace just then waits 5 seconds for it with
`wait: "old-page"`, and asks the user to close tabs that do not exist. This takes a workspace's first
start, or a browser without usable `localStorage`, and ends by itself.

Presence also covers only pages of the same workspace. Chromium deletes the files of the whole site,
so an old page that leads another workspace, or holds OPFS handles of its own, costs the new pages
their files in the same way, and they learn of it at their next save.

### Followers' views

A follower borrows a view of the leader's runtime instead of starting its own. Pages share no
memory, so the view carries the leader's shared terminals and a small published state, never a
filesystem port.

- `lease.serve(grants)` says which terminals each follower may show. The leader's `here` tells whether
  it serves any, so a leader and followers without shared terminals open no channel and load no code
  for this.
- A follower that is visible opens the channel `waffle-view:<volume>:<viewer>` for a fresh name,
  takes the Web Lock of the same name, and then asks with `show` on the presence channel. The leader
  waits in line for that lock. It gets it when the follower's page is gone, and then forgets the view
  and its size. If the browser took the lock from a page that lives, that page hears `over` and the
  leader's next `here`, and asks again.
- A reader requests the next byte and size generation. The leader retains 64 KiB by default,
  at least 1 MiB once a view has shown the terminal, and up to 4,096 grids. A size change
  takes effect before the bytes at its position. The leader's UI hears it through `local.onSize`.
- A first read or gap can request a checkpoint from the leader's emulator when the formats
  match. The leader sends opaque state with the parsed byte count and grid, then the retained
  bytes and resizes after it. If no usable state is available, `isCut` marks a fresh screen
  with recent output. A view requests this fallback two seconds after the capture notice.
  A frozen leader must resume before it can answer.
- The last frame of each answer has `isCurrent` set. It includes everything through the
  leader's reply. At EOF a connected view asks for the rest even without a pending read,
  puts the final frames into its stream and sends `Leave`. An empty final answer closes
  the stream without adding a frame.
- The leader observes the end when `local.output` reaches EOF or the page closes `local`.
  The page must read through EOF, cancel the stream so Waffle drains it, or close `local`.
  From that point the leader waits for every view to queue the final frames or detach.
  It releases any remaining copies after ten seconds and resolves `settled` once all
  copies are gone.
- The channel preserves send order. A final answer sent before expiry or withdrawal still
  delivers its frames and closes normally. Without that answer, withdrawal fails output
  with `EACCES`. A hidden view disconnected at EOF gets `EACCES` when shown again even
  if the app kept the grant. Leader loss fails open streams with `EPIPE`.
- Grant changes apply one after another. An unchanged grant stays in force while its terminal
  drains. A new grant never includes an ended terminal. Each new copy receives a higher number
  on the same connection, so the follower need only remember the highest number seen.
- A view has at most 16 KiB of input on its way. The leader says when the terminal has taken some.
  A follower that hides closes its channel and gives its lock back only after the terminal has taken
  all of it. Otherwise a paste would get a gap that nobody hears of.
- `shareTerminal` alone decides the terminal's size: showing it never resizes it, and the page that
  typed last wins. When that page goes, the one that typed before it wins again.

`shareTerminal` is part of `@waffle-os/runtime/workspaces`. The leader's side of views loads with the
first `serve`, and a follower's side when it first hears from a leader that serves.

## Alternatives considered

- **Always wait the window for `here`.** This was the first version. It added 250 ms to every start
  of a page with no other page open, the usual case.
- **Take a lock to learn whether it is free**, with `ifAvailable`. A page testing the workspace lock
  could make another page's start find it held, and a shared test of the liveness lock could delay
  the leader that is taking it.
- **Keep the old leader running after a clear, with its liveness lock held again in the new lock
  manager by a Worker started for that.** Its storage is gone, so nothing its programs write can be
  saved, and its runtime ends at the next checkpoint anyway.
- **Keep following an old leader after a clear and ask it now and then.** A frozen page and a closed
  one look the same, and giving up on a frozen one costs the new page its files.
- **Start a new page only after the old leader says `released` for that request.** Each answer would
  need the requesting page and the leadership, so that a replayed one could not start a page, and
  every end of a leadership would need its own message. Answering until the stop is proven gives
  the same guarantee with silence: a page that cannot prove it never goes quiet.
- **End a new page with an error that asks to close the site's other tabs.** The user would have to
  reload after closing them. The `old-page` wait gives the same reason and goes on by itself.
- **End a queued start by what its page hears.** A leader that closes says nothing, a frozen page hears
  too late, and a leader of another version is not understood. Programs that lock a file others may
  replace have the same problem, and compare the file they locked with the one at that path now.
- **Open the volume through the noted root itself**, without a comparison. After a Chromium clear, a
  lookup through the old root can delete the new files.
- **Compare in the kernel once the volume is open.** That is as safe, but the new files are opened
  first, and if a new page holds `meta` the old start waits its whole handoff time before it ends.
- **Number the checks, so that a new page can tell an old `intact`.** It spares the needless reload
  above, but changes the messages. While old and new versions are open together, neither would
  understand the other's `intact` and `lost`, and an old page could go on.
- **Listen the quiet second on every start.** Only the first start after a clear can meet a page
  from before it.
- **Look the workspace up in OPFS** to learn whether it is new. After a clear, the new page's lookup
  makes Chromium create the site's new OPFS, which the old page's storage check then deletes. In a
  profile on disk the new page's start then failed with `STORAGE_RESTART_REQUIRED` in 7 of 34 test
  runs, and in none of 46 without the lookup.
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
- **A window of output per view, with credit that the view gives back.** This was the version before.
  The leader kept a count, a state and a number for each terminal of each view, and a view that was
  hidden always started anew.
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
  Until a volume's first format has finished, a marker takes the place of the token's first half.
- After the site's data is cleared, a page open then usually needs a reload to use a workspace again,
  and a page opened later waits until they have closed the workspace's files, then 5 seconds more.
- The first start of a workspace in a browser waits 1 second, as does the first after a clear.
- With presence, a second tab follows the first instead of failing `WORKSPACE_BUSY`, and boots the
  workspace from disk when the first closes. The first tab's running processes do not move.
- A desktop leader that the browser freezes keeps the workspace until it thaws or closes, and
  other tabs report `suspended-leader` meanwhile.
- Followers see and type into the leader's terminals. A slow follower loses the output it could
  not keep up with and sees the recent scrollback instead, and the leader's screen never waits
  for it.
