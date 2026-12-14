# Right-size shared-memory defaults

Approved for later. Measure demand before changing memory-group or pipe-registry
limits. The baseline at `5ffb379b14` allowed 65,536 pages per group and 64 live
groups. The pipe registry now reuses 65,536 cells per root process tree. A cell
count limits simultaneous holds. It does not count pipes or lifetime uses.

## Matched measurements

1. Run the same revision and unchanged guests on Chromium, Firefox, desktop Safari
   and iOS Safari. Record commit, asset hashes, engine, OS, hardware and flags.
   Isolate profiles and processes and verify cleanup after each run.
2. Instrument allocation before startup. Record kind, caller, realm, lifetime,
   initial length and declared maximum. Count each backing once without retaining
   it. Report current lengths, peak committed bytes and resident memory separately.
3. Compare fresh pages with repeated runtime creation and disposal. Cover first
   and concurrent spawns, pipelines, sequential pipe churn, fork, sockets and
   concurrent group growth with real Bun and shell workloads.
4. Record startup time, peak live cells, group demand, failures and reservations
   after disposal and physical Worker termination. Measure release separately
   from ownership changes. Safari can reserve the full declared maximum up front.
5. Repeat with identical inputs and repetitions. Run `process-pipe-recycling.test.ts`,
   `pipe-registry-reuse.test.ts`, the memory-group tests and the browser suites.

## Decision

Preserve page-zero exclusion, physical-stop debt, member admission, pins, watches
and backing accounting while a group grows. Check that the last hold fences cell
reuse and exhaustion still returns `NFILE`. Reject stale cursors, lost data,
broken cancellation, stranded holds or unapproved desktop capacity loss.
Require matched timings for speed claims and iOS results for iPhone admission.
