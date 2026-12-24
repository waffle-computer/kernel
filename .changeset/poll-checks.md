---
"@waffle-os/runtime": patch
---

`poll` tells a program that asks for `POLLIN` and `POLLRDHUP` together about both. `poll_oneoff` refuses a type or a clock that doesn't exist with `EINVAL` in its event, and tells only of the clocks whose time is over. `clock_time_get` and `clock_res_get` refuse other clocks than the four of WASI. More calls answer `EFAULT` for an address outside the program's memory, and they do it before they change anything: `clock_time_get`, `fd_read`, `fd_seek`, `umask`, `path_readlink`, `tty_openpt` and `tty_open_peer`. Every call with a path does the same when the path is not all inside the memory, where it took the part that was for a shorter name. A deadly signal that only the mask of `ppoll`, `pselect` or `epoll_pwait` kept out ends the program when the call is over.
