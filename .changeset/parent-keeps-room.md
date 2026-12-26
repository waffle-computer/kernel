---
"@waffle-os/runtime": patch
---

A program no longer ends with signal 9 because of its own `fork` where `fork` could still answer `ENOMEM`. After the browser has had no memory for some program, every Worker checks before `fork` answers that the parent can go on. This stops once no memory was refused for a minute and the browser has given some again. A program also stays in a Worker that has room for it, instead of moving to one that may have none.
