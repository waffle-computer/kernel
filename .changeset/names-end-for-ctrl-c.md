---
"@waffle-os/runtime": patch
---

On the new kernel, Ctrl-C can stop every call that waits while the page brings a file or a name, such as `stat`, `access`, `rename` and `posix_spawn`: a handler without `SA_RESTART` for `SIGINT`, `SIGTERM`, `SIGHUP` or `SIGQUIT` ends the call with `EINTR`. No other signal does so any more, so an `open` goes on when a child ends or a timer goes off.
