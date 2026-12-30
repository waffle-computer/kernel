---
"@waffle-os/runtime": patch
---

A Worker now releases older compiled programs when you run many different files while another one is still compiling. If more than 32 files are compiling at once, the cache shrinks as they finish.
