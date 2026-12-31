# 013. Workspace presence and parking

## Status

Accepted. Extends [ADR 002](002-page-owns-one-runtime.md) and [ADR 011](011-opfs-workspaces.md).

## Context

A browser can suspend a hidden page. If the page still owns the
workspace, a second tab may wait for a lock the first tab cannot release.
The first page can also have live programs and open files that must stay
together.

## History

The original design parked several workspace volumes together. All
volumes had to stop taking requests within 1.5 seconds or all resumed.
Each I/O Worker then flushed its files and closed the metadata file last
before releasing the locks. This protocol ended with multi-volume mounts.

Today a
runtime owns [one saved root](../storage.md#where-the-files-are). Parking
releases that volume's lock. Other tabs can follow the leader or take
over when it parks.

## Current decision

### Parking

A runtime can save its volume and let go of storage while keeping its
programs in memory. See [parking](../storage.md#park-a-hidden-page) for
the policies, handling a return and reporting loss of ownership.

### Presence

The workspace lock determines who leads. The disk Worker holds it and
the browser releases it when that Worker ends.

- `here` tells a page whom it follows. It names the leader's runtime, and `navigator.locks.query()` says
  whether that one's disk Worker has the workspace lock. So a late message from the last leader, or one
  from a page whose locks a clear split off, starts nothing, stops nothing and brings no follower back.
  Only the leader that a page follows already is believed without that look. A page that leads or has parked
  leaves such a message aside and doesn't look, because the look costs other pages their place in Chromium's
  back/forward cache.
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
  clear, the browser deletes the new page's files once the old page closes its own. The new page then reports `storage-lost`.

### After the site's data is cleared

An old page can hold locks and file handles from before the clear.
The disk Worker checks for a change of storage and the page reports
`storage-lost`. A replacement volume uses a new path. Reload old tabs
before opening the replacement. See [storage loss](../storage.md#storage-cleared-under-a-live-runtime).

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

## Consequences

A follower can display the leader's terminals without opening the disk.
A leader that parks has to grant access again after it resumes.
An app must handle the case where another tab has changed the volume.
See [the example](../storage.md#workspace-presence).
