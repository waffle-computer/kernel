---
"@waffle-os/runtime": patch
---

Killing a program while it or one of its threads is still starting no longer logs `process controller failed`. What was starting could find its pipes, filesystem or command already gone, and the runtime reported that as an error. A thread or process that fails to start in a program that goes on is still reported.
