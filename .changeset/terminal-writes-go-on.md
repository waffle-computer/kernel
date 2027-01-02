---
"@waffle-os/runtime": patch
---

A blocking write to a terminal goes on as soon as all of it has room. Before, a short write could wait for twice the room it needed.
