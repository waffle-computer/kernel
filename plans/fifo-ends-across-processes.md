# FIFO ends across processes

Approved. Only the Bash cases in §3 and the utility check in §4 remain.

FIFO open serves every FIFO end through the fs kernel. Exec, spawn and fork carry a FIFO end by its
kernel slot, as they carry a relayed plain-pipe end, so the end works in a child, an exec successor
and a fork child as in the process that opened it.

## 1. A FIFO end crosses on the adopted slot path (done)

A relayed FIFO end is marked `markSlotRelayedEndpoint` (`core/relay/pipe.ts`), the marker the
relayed plain-pipe end uses, so the descriptor codec exports it as a `ResourceKind.ENDPOINT` token
by its `(fd, incarnation)`. The kernel clones a slot it relays by slot
(`ProcessFdTable.relaysBySlot`): a pipe end whose ring the parent's table holds, or a FIFO end. A
staged table reports either as an endpoint entry. The child adopts the end through the relay
(`DescriptorTable.adoptEndpoint`) and never maps it as a ring binding. A FIFO end's ring
reservation belongs to its open file description, so `inheritHolds` takes none for it: every copy
is a reference to the same description, the FIFO node's reader and writer counts do not change when
an end crosses, and end of file and `EPIPE` follow the description's last close in any process.

`tests/fifo-ends-across-processes.test.ts` covers a FIFO writer and a FIFO reader crossing into a
spawned child by both clone paths, into an exec successor, into a fork child, and from a fork child
into its exec successor; in each the other side sees end of file or `EPIPE` only once the last copy
closes. `tests/fifo-open.test.ts` checks that exact and legacy spawn and exec export the end as an
endpoint token.

## 2. `addopen` closes first

For an exact spawn the staged child drops the target guest number before path lookup.
Opening `/dev/fd/9` into fd 9 fails with `ENOENT` even after `dup2(9, 8)`. Opening
`/dev/fd/8` into fd 9 still succeeds.

A shared kernel slot stays open for the other bindings. A sole binding releases its description
before lookup and reuses the same slot even when the table is full. The kernel checks the root preopen
before releasing the old slot, even when replacing that preopen. Later path actions still need
a live root preopen.

With explicit bindings and `exactDescriptors` omitted or false, the target is a staged kernel
slot. The kernel closes that slot before lookup and preserves a different source mapped to the
same guest number. Both paths leave the parent intact (#1566, #1568).

`tests/spawn-addopen.test.ts` checks both paths through the process owner.
`tests/fixtures/libc-posix-spawn-exec.c` compares the pipe cases with Linux `posix_spawn` and
checks that both child writers reach the parent before end of file.

## 3. Tests through real programs

The C fixture `tests/fixtures/libc-pipe-fstat.c` covers two ways to supply stdin.

In the inheritance case (#1569), the parent opens both FIFO ends, unlinks the path and
spawns a child with the reader as stdin. After closing its own reader, the parent writes
the payload and closes the last writer. The child checks the bytes and EOF.
The page records the endpoint passively and the child's filesystem lane serves it.

In the `addopen` case (#1574), the child starts with neither end open. A separate writer
waits for the first file action to create a marker. It checks that the action after the FIFO
open has yet to run, then opens the write end. The child reads the payload and EOF on stdin.

Bun runs both cases through the default launcher in `tests/wasi-libc.test.ts`. Node, Chromium,
Firefox and WebKit run the same fixture through the libc test adapters against native Linux
output. `tests/staged-fifo.test.ts` and `tests/staged-fifo-owner.test.ts` cover progress on the
same lane, cancellation, ordered errors and resuming without replaying earlier actions.

The Bash checks remain open. Verify that `cat < fifo` reads the writer's bytes and that
`exec 3<fifo; child` lets the child read through fd 3.

## 4. Tests deferred from FIFO open

The paths, rendezvous, abandoned `CREATE`, holder pid, cross-root and owner-fault tests landed in
`tests/fifo-open-paths.test.ts`, `tests/fifo-cross-root.test.ts`, `tests/fifo-owner-fault.test.ts`
and the process-groups libc guest.

The `posix-modes` FIFO case calls `mkfifo(3)`. No program package ships a `mkfifo` command yet.
Add the command check when the utility ships. Run it and the Bash cases on Bun and in Chromium,
Firefox and WebKit Workers before closing this plan.
