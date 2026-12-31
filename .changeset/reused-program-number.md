---
"@waffle-os/runtime": patch
---

A new command that gets the process number of an ended one can no longer use that command's graphics session, find its open graphics connection or get its exit status. A graphics message that a killed program sent before its end no longer opens or closes the connection of the new one. Signals to the ended command don't reach the new one, and the ended command finishes.
