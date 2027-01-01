---
"@waffle-os/runtime": patch
---

A program can connect through the relay to an address that it looked up a moment ago, also when the DNS lifetime of the answer was 0 or is over. Before, it got "Permission denied". The page's connector now gets a name in `target.names` for at least 120 seconds after its answer, unless newer names or addresses push it out. If your own connector allows a destination by its name, resolve that name again first, as the relay does.
