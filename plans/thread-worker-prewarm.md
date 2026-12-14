# Profile kill latency with three busy siblings

Kill-to-exit of a threaded process with 3 busy siblings, 9 paired rounds:

| Main thread | Legacy route p50 / p95 | Thread images p50 / p95 |
| --- | ---: | ---: |
| parked in a wait | 8.2 / 9.6 ms | 20.4 / 25.2 ms |
| spinning | 8.9 / 11.4 ms | 21.8 / 25.4 ms |

The two routes are timed to different endpoints. Thread images are timed from
`runtime.spawn(...).signal(9)` to its `result`, which includes stopping every image of the
process. The legacy route is timed from its test host's `kill` to its supervisor's exit report.
Profile the thread-image path from the signal to the exit report and on to `result`: the owner's
kill, each image's stop and exit proof, and the backing's images fence. Fix any local hot spot,
and re-measure with both routes' endpoints stated.
