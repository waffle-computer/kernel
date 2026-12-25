---
"@waffle-os/runtime": patch
---

`shareTerminal()` and `lease.serve()` work on the new kernel, so a tab that follows can show the leading tab's terminals and type into them. A tab that is hidden for a while goes on where it was instead of starting its screen anew, and one that is slow starts anew much less often, because 1 MiB of output is kept once another tab has shown a terminal. `shareTerminal()` takes the terminals of a system that `boot()` started: its console, and those of `openTerminal()`. An app that grants a terminal it can't share now hears of it through its page's `error` event.
