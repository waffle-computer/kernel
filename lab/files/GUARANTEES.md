# What file storage promises today

Read from kernel `5339e6798`. Paths are under `packages/waffle/vfs/`. "Volume" is one Diskfs disk on OPFS. A RAM root (tmpfs) promises nothing past the page.

## When a change is where

| Moment | State |
| --- | --- |
| A write, create, rename or unlink returns | It is applied in the memory of the filesystem kernel Worker, and every later call by anyone sees it. Nothing has been sent to OPFS (`docs/vfs.md`, "Durability") |
| 40 ms without another change, at most 5 s after the first one | A background commit starts (`worker/host/background-sync.ts:6`, `:9`) |
| 4 MiB of unsaved blocks | A commit starts at once (`diskfs/commit/write-pressure.ts:16`) |
| 8 MiB of unsaved blocks | New writes wait for the commit that is running (`write-pressure.ts:19`) |
| The commit | All unsaved blocks go to new places in the extent files, then every touched extent is flushed, then the inactive one of two root slots is written and `meta` is flushed (`diskfs/commit/commit-root.ts:139`, `:147`, `diskfs/opfs-io-worker.ts:1108-1116`). So one commit costs at least two flushes, and the first one of a session a third for the open token (`:1037`) |

## The list proposals are judged by

| # | Promise | Where it comes from |
| --- | --- | --- |
| G1 | **A crash leaves a prefix.** After a killed tab, browser or power cut, the volume holds every change up to some commit and none after it, across all files. A half-written commit is never seen: no durable root names any of its blocks | `diskfs/engine.ts:1510-1521`, `commit-root.ts:147` |
| G2 | So `write` new file, `rename` over old, without `fsync`, gives the old or the new contents after a crash, never an empty file. Rename replaces atomically for live readers too | follows from G1; `docs/vfs.md:89`, `diskfs/mutations.ts:364` |
| G3 | **At most the last commit window is lost**: 40 ms of quiet, or 5 s under steady writing, or about 8 to 16 MiB | the table above |
| G4 | **`fsync` answers after its data is durable**, and with it everything any program changed before it: it commits the whole volume. `fdatasync` is the same call | `core/wasi.ts:1110-1111`, `ofd.ts:564`, `commit-root.ts:241` |
| G5 | `fsync` reports failure as often as it is asked until a commit lands. Data whose commit failed for lack of space stays in memory, readable, and is tried again. Adding calls fail with the same cause, deletes still work | `docs/storage.md` "When storage is full", `diskfs/commit/failed-commit.ts` |
| G6 | `close` promises nothing about disk. It releases locks and the last reference to an unlinked file | `ofd.ts:616` |
| G7 | `O_SYNC` answers after the commit that holds that write | `ofd.ts:1069` |
| G8 | **A killed program Worker cannot damage the file system or lose a finished call.** Calls that returned are in the kernel Worker. The call in progress is applied whole or not at all, per mutation: a failure rolls the operation back | `diskfs/engine.ts:553`, `transport/kernel-dispatcher.ts:782` |
| G9 | One `write` is not interleaved with another on the same inode, however large. A write up to the stage buffer is one mutation. A larger one is several, and a kill can leave a prefix of it | `ofd.ts:206`, `:1104`, `:984` on |
| G10 | `O_APPEND` picks the end together with the write. `O_EXCL` has one winner. Each name change is one step for every observer | one kernel Worker, `engine.ts:288` |
| G11 | An unlinked open file stays usable until its last close. If the page dies first, the next mount frees it | `diskfs/open-inodes.ts`, `diskfs/stages.ts:695` |
| G12 | `runtime.dispose()` commits everything, rejects if it could not, and keeps the workspace lock until the I/O Worker is proven stopped. Closing the tab without it keeps only what was committed | `docs/storage.md` "Dispose a runtime" |
| G13 | One owner per volume at a time, by an exclusive Web Lock | `diskfs/workspace-lock.ts` |
| G14 | A lost I/O Worker or a failed flush is final for the mount: later writes and syncs fail, reads give the last saved data | `docs/storage.md`, `diskfs/opfs-disk.ts` |

## What it does not promise

- That `write` or `close` survived anything. A program that needs that calls `fsync`.
- Which of two programs' unsynced changes to different files survive separately. They are always lost or kept in order, which is stronger than ext4.
- Anything stronger than the browser's own `flush()`. What `flush()` does on a power cut is up to the engine and the operating system. See "What a flush is" in the report.
