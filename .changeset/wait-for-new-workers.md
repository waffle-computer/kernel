---
"@waffle-os/runtime": patch
---

Programs that a page starts together also get Workers of their own when these take longer than 100 ms to start, as they mostly do in Firefox and Safari. Until now a program that had waited for so long went to a Worker that was already busy. Now it waits up to a second for one that is on its way, but not after its start has failed.
