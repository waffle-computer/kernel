---
"@waffle-os/runtime": patch
---

Start a threaded, graphics or audio program while other commands keep starting. Each new command could refill the spare Worker that the program was waiting to replace, until its launch gave up with `Waiting for spare Worker slot`.
