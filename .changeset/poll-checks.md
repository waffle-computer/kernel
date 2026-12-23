---
"@waffle-os/runtime": patch
---

`poll` tells a program that asks for `POLLIN` and `POLLRDHUP` together about both. `poll_oneoff` refuses a type or a clock that doesn't exist with `EINVAL` in its event, and tells only of the clocks whose time is over. `clock_time_get` and `clock_res_get` refuse other clocks than the four of WASI. A call that gets an address outside the program's memory answers `EFAULT` and changes no file and no descriptor. Before, most of them ended the program, and a path that only began inside the memory was taken for a shorter one. A deadly signal that only the mask of `ppoll`, `pselect` or `epoll_pwait` kept out ends the program when the call is over.
