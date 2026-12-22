---
"@waffle-os/runtime": patch
---

End every wait on a notification relay whose Worker exits without an error. An exec, or a program falling asleep, waited for its answer for good when another program used the same relay. The other programs on that relay hung too. They now end with status 1, as they already did when the relay reported an error.
