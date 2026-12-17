# Open POSIX Test Suite programs

These programs come from the Open POSIX Test Suite as vendored in
[waffle-computer/wasi-libc](https://github.com/waffle-computer/wasi-libc) under
`test/open-posix-test-suite`, at commit `7275bde73b137c1f1b52ad843dd88b528e2b5f2a`. The suite is
licensed under GPL-2.0; [`COPYING`](COPYING) is its licence
text, from the same commit. They are test inputs only and are not part of the published
package. `../build.ts` compiles each one natively as the Linux oracle and for Wasm.

`posix-<interface>-<test>.c` is `conformance/interfaces/pthread_<interface>/<test>.c`. `posixtest.h`
is `include/posixtest.h`, and `testfrmw.c` and `testfrmw.h` are the copies in
`conformance/interfaces/pthread_kill/`.

Two kinds of local change:

- Thread start routines, cleanup handlers and signal handlers that upstream defines with an empty
  parameter list are given their real parameters. `pthread_create`, `pthread_cleanup_push` and
  `sigaction` call them through a pointer, and Wasm traps on an indirect call whose signature does
  not match. This touches `posix-kill-1-1.c` and the cancel programs.
- `posix-kill-8-1m.c` (from `pthread_kill/8-1.c`) and `posix-cancel-5-2m.c` (from
  `pthread_cancel/5-2.c`) leave SIGUSR1 and SIGUSR2 unblocked in main, so the main image takes
  `kill(getpid())`. Waffle delivers a process-directed catchable signal only to the main image.
  `posix-kill-8-1.c` is the unchanged original and is not built until secondaries take
  process-directed signals.
