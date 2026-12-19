---
"@waffle-os/runtime": patch
---

A program that closes its GPU connection can open the next one at once. Before, the open could fail with `EINVAL` until the page had heard back that the old connection was gone. The same applied to a program with eight connections that closed one and opened another.
