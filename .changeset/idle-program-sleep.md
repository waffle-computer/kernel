---
"@waffle-os/runtime": patch
---

Let an idle single-threaded program give up its Worker and memory while it waits for terminal input, then continue the same read or poll when input, a signal or its deadline arrives. Programs opt in through their libc, and none of the published ones do yet.
