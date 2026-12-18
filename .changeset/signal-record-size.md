---
"@waffle-os/runtime": patch
---

Signals no longer overwrite 4 bytes of a program's stack. In 0.0.201 and 0.0.202 the kernel wrote a 28-byte signal record, but programs built with wasi-libc `waffle-v0.4.27` or older reserve 24 bytes for it, so a signal given to a handler changed whatever the interrupted code kept behind the record. In `dash` this could make a pipeline lose its output and still exit 0. The record is 24 bytes again. A queued signal's sender uid now travels inside it, so `si_uid` is 0 until libc reads it from there.
