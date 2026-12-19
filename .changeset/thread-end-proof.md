---
"@waffle-os/runtime": patch
---

A thread that returns now ends as soon as its Worker reports that nothing of it is left running. Its ids, filesystem lane and place in the process are free at that point, and only its memory charge waits for the Worker to exit. Before, all of it waited for the exit.
