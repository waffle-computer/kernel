---
"@waffle-os/runtime": patch
---

`poll` tells a program that asks for `POLLIN` and `POLLRDHUP` together about both. `poll_oneoff` refuses a type or a clock that doesn't exist with `EINVAL` in its event, and tells only of the clocks whose time is over. `clock_time_get` and `clock_res_get` refuse other clocks than the four of WASI. A call that gets an address outside the program's memory answers `EFAULT` and does nothing, where it ended the program before.
