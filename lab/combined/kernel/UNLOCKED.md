# What a Worker writes without the lock

`condemn` ends the programs of a Worker at once, for everybody. The Worker itself goes on until the browser stops it. It can't
change the tables under the lock any more, because it finds its mark in `Head.RETIRED` first. But it can still do what takes
no lock.

**The rule: whatever a Worker may write without the lock stays out of use until that Worker is proven gone.** `condemn` ends
the programs, and `recover` gives the rows away. A look at the mark right before a store would not be enough, because the
mark can come between the two.

So a new store without the lock needs a line here, and one of these reasons. Otherwise it takes the lock.

## Kept until `recover`

| What is written | Where | What keeps it |
| --- | --- | --- |
| Blocks that a call or a pipe fills | everywhere | `QUARANTINE_TAG` |
| The signal mask | `quickMask` in `core/fast.ts` | the row of the thread, `P.HeldBy` |
| Whether it computes, and its CPU time | `setRunning`, `setTime` | the row. After a process was given to another Worker, neither is written here |
| Load rows and questions, by the number of the process | `files.ts`, `lab/late/questions.ts` | the row, because its number isn't used again |
| Name and arguments for `/proc`, for a process with one thread | `lab/late/commands.ts` | the row |
| The position of a file that only one process with one thread has | `readNext`, `seek`, `advance` in `files.ts` | the file stays open, `staysOpen` |
| Where a directory is read on, `H.DIR_AT` | `readdir` | the file stays open. It is also only a hint |
| A Wasm memory and how large it is, `M.Pages` | `setMemoryPages`, `growMemory` | `M.Lost` |
| Its own row, also how long programs have run there (`W.Ran`), and its bit in `G.Starving` | `W.*`, `countRun`, `starve` | its number isn't used again |

## Harmless at any time

- **Words that only count up and wake:** `P.Wake`, `W.Wake`, `W.Woken`, `G.Demand`, `Head.DISK_WAKE`, `Head.SYNC_WANT`,
  `QUESTIONS`, `G.OverWake`, `G.ScreenWake`. Whoever wakes looks again at what it waits for, and one more round of saving changes nothing.
- **The size of a process for `/proc`,** `P.Pages`. Each thread writes it into the row of the first one, which isn't kept when only another
  thread loses its Worker. A late store there makes `/proc` say a wrong size for whoever has the row by then, until that one
  stops its clock. Nothing else reads the word.
- **Hints:** `P.USED` of a page (which one is pushed out first), `G.Notes`, `G.Screens`.
- **Stores inside the lock** that are atomic only for the order: `P.Pending`, `P.Waiters`, `P.Still`, `Y.Wanted`, `L.Shown`,
  `G.FileHint`, `G.PipeHint`, all sequence words. The bytes of a pipe are copied inside the lock.
- **Written by the page only,** which nobody condemns: `Y.AskedSize`, `Y.AskedEnd`, `L.RawHead`, and `L.OutTail` when output
  is taken.
- **Words of a lane:** they belong to one lane, and no other program gets it.

## With the lock, because nothing keeps the row

`O_APPEND` and the other flags of an open file, options and limits of a socket, the settings of a terminal, a new name for
`/proc`, and the position of a file for each thread that isn't the first of its process. Such a thread can lose its Worker
while the process goes on, and then the process may close the file.

## When everything is held back

Nothing waits for `recover`. `fork` answers `EAGAIN`, and `open` answers `ENFILE`. The page can still start programs, because
some rows are kept for it. Pipes, sockets, terminals, locks and directories are free at once.

One thing does wait: a process with threads in several Workers that has called `exec`. When the Worker of its first thread is
condemned, the next program starts at `recover`. It can be ended until then.

The cases with fixed steps are in `held.test.ts`.
