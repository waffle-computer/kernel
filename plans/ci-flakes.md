# Unresolved intermittent failures

## Package job hangs in inherited-fd-review.test.ts

The blocking spawn hang resisted isolated and parallel runs under load. On recurrence,
read the spawn watchdog record and stall report together. PENDING with a live owner and
no delivered request points to MessagePort delivery to a fresh Worker. CLAIMED points
inside `serveSpawn`. Check Worker failure if the owner died. DONE bypasses the watchdog,
so look for a client stuck in a futex wait in the stall report.

## Firefox quiet startup

In `tests/start-failure-quiet-browser.ts:241`, the nested terminal case reported both
the expected lazy loader rejection and a collected process incarnation. Repeat the quiet
cases in `process-recycling-browser-runner.ts firefox` under CPU contention. Trace which
host path reports SRCH after the parent collects the failing grandchild.

## Chromium WebTransport crash

The published client's `g6.client.paused-reader-webtransport` pushed 1 MiB into a paused
16 KiB reader. Two of four loaded runs crashed the renderer with SIGSEGV, SEGV_MAPERR
at `chrome-headless-shell+0x787d8a3` in build 1248. The 64 MiB download had the same
signature. No OOM kill appeared. Compare renderer stacks for both cases before S4.

## Firefox relay navigation

The relay timed out in the list group before the suite page said hello. Both main
and the port fixture change failed once in twelve interleaved runs. Time the foreign
page load, sentinel service worker registration and suite page load separately.
`NetworkDesktopDriver.navigate` gives all three steps a single 20 s budget.

## Parallel host-storage controls

Concurrent Chromium and WebKit controls saw incorrect ledgers, list timeouts,
IndexedDB NotFoundError and foreign pages at cleanup. A single suite passed at the
same load. Compare isolated and simultaneous runs of `tests/page-runner/browser-controls-runner.ts`.
Check whether the processes share storage, sentinel state or ledger entries.

## WebKit teardown

Watch for browser resource closure failures on the persistent context and browser.
When CI captures a process tree, identify the stuck process and its wait channel.
Distinguish that failure from the slow native close control that delayed context closure.
