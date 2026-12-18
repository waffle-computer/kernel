---
"@waffle-os/runtime": patch
---

Pin `waffle-computer/wasi-libc` `waffle-v0.4.31`: `setvbuf` gives stderr a line or full buffer when a program asks for one without passing a buffer, as glibc does, so a shell's redraw reaches the terminal in one write instead of one per character. `siginfo_t` names the sender's uid again for `sigqueue` and `pthread_kill`; programs built with `waffle-v0.4.28` to `waffle-v0.4.30` read it as 0 until they are rebuilt.
