# Endpoint slot follow-ups

## Endpoint transfer

Exercise spawn and exec from a lane that inherited another lane's pseudoterminal
or synthetic file. Verify I/O through the successor and check that rollback drops
only its own holds. Use the pipe and FIFO cases in `tests/endpoint-export.test.ts`
and `tests/fifo-ends-across-processes.test.ts` as controls. Embedder callback streams
remain unsupported.

Check root exec with a relayed pipe end. Reserving a mapping requires a task identity
for the page root's kernel context. Keep the failure explicit until that binding exists.

## Interrupted release

A Worker can stop after claiming a `RELEASE_HERE` reply. The ring reference may
then survive until process revocation and the terminal hold until its epoch ends.
Exercise exec with the same pid and verify cleanup even if the old image stops
inside release. Check that a retired image cannot transfer terminal holds while
its last requests settle.

## Relay costs

Measure small reads and writes in browsers before mapping rings directly in children.
In seven Bun runs of 5,000 rounds, a 1-byte or 64-byte write and read took 24 to 25 µs
through `ENDPOINT_IO` and 2.2 to 2.9 µs locally. Use `tests/endpoint-relay-benchmark.ts`.

When the installer is unknown, `NoticeWaits` checks all roots. Unrelated notices can
delay a missing mapping report. Revisit root attribution if that delay needs a bound.
