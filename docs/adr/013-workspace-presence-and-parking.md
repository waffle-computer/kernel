# 013. Workspace presence and parking

## Status

Accepted. Extends [ADR 002](002-page-owns-one-runtime.md) and [ADR 011](011-opfs-workspaces.md).

## Context

A runtime that owns a persistent workspace holds its Web Lock and, through its OPFS I/O Worker,
synchronous access handles on the volume's files. iOS freezes a hidden page and its workers almost
at once, and touch-only Android does the same after a while. A frozen owner cannot answer a
`requestTakeover`, and it keeps the lock and the handles, so every other tab waits behind it until
the page is discarded. Asynchronous work in `pagehide` does not reliably finish on Safari, so the
owner must let go while it is still running, not on its way out.

Letting go cannot cost the page its processes, which live in kernel memory. It also cannot cost
correctness when the page comes back: another tab may have written the workspace in between, and
the returning owner's open files can pin revisions whose blocks are free under the latest root.

## Decision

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
A takeover and a park never overlap. A runtime answering `requestTakeover` does not park, and a
park that has not released its locks gives way to a takeover that arrives. A park past `DETACH`
holds no lock, so the runtime answers no takeover and the requester takes the free lock.

One page-wide controller is the only listener for `visibilitychange`, `pagehide` and `pageshow`.
A filesystem that registers on a page already hidden counts as hidden at once. The controller
runs each change through every persistent filesystem in arrival order, and the kernel runs one
park or reattach at a time, so a quick hidden-visible pair cancels a park that has not detached.
The controller loads only for a persistent root, and the park code only on the first park.

## Alternatives considered

- **Release in `pagehide`.** Safari does not finish asynchronous work there, and a synchronous spin
  can close only clean volumes.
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

## Consequences

- Another tab can open a workspace whose owner is hidden on iOS or touch-only Android, and the
  owner resumes in place when nobody wrote meanwhile.
- A returning owner that was superseded loses its in-memory processes and must boot again.
- Parking commits on every hide, so a workspace whose commit does not finish within the budget
  stays held, and other tabs keep waiting for that owner.
- `meta` gains a 16-byte record after its superblocks; older volumes gain it on their first change.
