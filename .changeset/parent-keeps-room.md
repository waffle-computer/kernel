---
"@waffle-os/runtime": patch
---

A program no longer ends with signal 9 because of its own `fork` where `fork` could still answer `ENOMEM`. After the browser has had no memory for some program, `fork` checks before it answers that the parent can go on, also in other Workers. After a minute without a refusal the browser is asked again, and the check ends when it has memory. A program also stays in a Worker that has room for it, instead of moving to one that may have none.
