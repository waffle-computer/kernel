---
"@waffle-os/runtime": patch
---

Programs no longer hang when the Worker that passes notifications to them exits without an error. An exec, or a program falling asleep, waited for that Worker's answer for good when another program used it too, and the other programs hung as well. The other programs now end with status 1, as they already did when that Worker reported an error.
