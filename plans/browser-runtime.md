# Browser runtime follow-ups

## Recovering quarantined pipe slots

If a Worker dies inside an active section, quarantine its ring. Each abandoned
section can cost one of 16 default slots per direction. A timeout or logical
revocation cannot prove that the Worker stopped.

Reproduce with `bun test packages/waffle/tests/pipe-reuse-worker.test.ts --test-name-pattern
'physically paused Bun Worker death'`. A real Bun Worker pauses in its publication CAS, the
host revokes and terminates it without releasing the gate, and the raw epoch remains at one
active section. The other slot continues to reclaim. The test owns Worker termination and
controller disposal in `finally`.

Recovery needs a trusted, exact native-stop acknowledgement associated with that slot's
incarnation, plus proof that no admitted native copy can still finish. Browser `terminate()`
and registry collection do not provide that proof. Add delayed-copy, stale acknowledgement,
replaced incarnation and physical-death controls before clearing any abandoned count. Keep
finite quarantine if no platform-independent proof is available.

A quarantined writer slot now also keeps the pages its interrupted write mapped: at most 16
shared payload pages (writers leave the pool's last two to deliveries) and one record page.
Its two reserved pages, and every other writer's, are untouched, so the pipe keeps working
with less burst room. Those pages lie ahead of the slot's published cursor, where only a fenced
sweep may free them. Run `Ring.sweep(true)` only with that proof.

## Small pipe writes

Each read and write sends two notify pairs, allocates a 64-bit ticket and scans
16 writer slots in `PipeState.source`. Benchmark an occupied-slot count or a
single notify word. Preserve the scan's ceiling rule.

`PageMap.find` and `reservedBusy` read halves of 64-bit entries with 32-bit
atomic loads. Writers use 64-bit stores and CAS. Producers read stable entries
and a reader copying through a torn view loses its consuming CAS, but ECMA-262
classifies the overlap as a data race. When checking the pipe memory model,
compare 64-bit loads and measure the extra BigInt cost per lookup.

## Exec admission

Pause a spawning thread after row publication, before its second admission
check. Let exec close image admission. Assert that spawn returns `-ESRCH`,
the caller's image stays current and no reservation leaks.

Require `commitReplacement` for directory-backed processes or assert its
presence when the directory row exists. The optional supervisor hook closes
directory admission during exec.

## Network buffer growth

Idea. The `network.buffer.js` fallback is Binaryen's wasm2js translation of `network.wasm`. Its
`memory.grow` allocates a new `ArrayBuffer` of the full new size and copies the old contents, so
the old buffer becomes garbage on every growth. The allocator regression's 136 growths up to
545 MiB allocate about 37 GB in total and peak at 3.8 GiB RSS in Bun, against 591 MiB for the
Wasm form (`tests/network-growth-control.ts` now collects after each growth to bound the test).

Candidate fix: post-process the generated module so it grows one resizable `ArrayBuffer` in place
with `resize()` and rebuilds the heap views over the same buffer. Before starting, check:

- A `docs/bun-patches.md` row and section for the post-processed Binaryen output.
- Before/after peak RSS and growth time for both forms on the same trace.
- `docs/shared-memory.md`: Safari on iOS reserves a resizable buffer's whole `maxByteLength` up
  front, so the declared maximum (the 16384-page envelope, 1 GiB) counts against the iPhone
  reservation budget, not its current length. If that is too much, keep copy growth.
