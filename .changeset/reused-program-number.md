---
"@waffle-os/runtime": patch
---

A new command that gets the process number of an ended one can no longer use that command's graphics session, find its open graphics connection or get its exit status. Signals to the ended command don't reach the new one, and the ended command finishes.
