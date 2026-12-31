---
"@waffle-os/runtime": patch
---

A terminal that the page reads by its name, such as `readFile("/dev/pts/0")`, stays free for the session of a program. The page took it before when no session had it, and then no program could.
