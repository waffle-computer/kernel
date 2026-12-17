---
"@waffle-os/runtime": patch
---

`close` and `dup2` return once the pipe, FIFO or terminal end they closed is released, so every thread sees it closed at once. A nonblocking `read`, `write`, `poll` or `epoll_wait` right after a close could miss the end of file, the `EPIPE` or the hangup when another thread had made the pipe or terminal, and `epoll_wait` could miss it on any FIFO. A close still returns at once while another thread is reading or writing that end.
