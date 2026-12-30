---
"@waffle-os/runtime": patch
---

After the browser has had no memory for some program, a forked child and a program that is about to start stay in the Worker that has reserved memory for them. They could move to another Worker before, and end there with signal 9 when the browser had none. A Worker now also tells the others that the browser had no memory when it could help itself, and always hears it from them, so `fork` answers `ENOMEM` there too.
