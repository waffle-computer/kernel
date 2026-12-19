# Open POSIX Test Suite programs

These programs come from the Open POSIX Test Suite as vendored in
[waffle-computer/wasi-libc](https://github.com/waffle-computer/wasi-libc) under
`test/open-posix-test-suite`, at commit `7275bde73b137c1f1b52ad843dd88b528e2b5f2a`. The suite is
licensed under GPL-2.0; [`COPYING`](COPYING) is its licence
text, from the same commit. They are test inputs only and are not part of the published
package. `../build.ts` compiles each one natively as the Linux oracle and for Wasm.

`posix-sem-<call>-<test>.c` is `conformance/interfaces/sem_<call>/<test>.c`, and every other
`posix-<interface>-<test>.c` is `conformance/interfaces/pthread_<interface>/<test>.c`. `posixtest.h`
is `include/posixtest.h`, and `testfrmw.c` and `testfrmw.h` are the copies in
`conformance/interfaces/pthread_kill/`.

Three local changes. Thread start routines, cleanup handlers and signal handlers that upstream defines
with an empty parameter list are given their real parameters. `pthread_create`,
`pthread_cleanup_push` and `sigaction` call them through a pointer, and Wasm traps on an indirect
call whose signature does not match. This touches `posix-kill-1-1.c` and the cancel programs.

The 22 `posix-sem-*.c` programs that upstream gives a 20-byte name buffer have 50 bytes here, the
size its other `sem_open` programs use. A long test name or process id overflows 20 bytes.

`sem_close/3-2`, `sem_open/15-1` and `sem_unlink/6-1`, `7-1` and `9-1` add their process id to the
name of their semaphore, as the other programs do, so two native runs on one machine don't share it.

Four programs that use a named semaphore are not here. `sem_unlink/3-1` and `sem_post/8-1` need
root. `sem_unlink/2-2` and `sem_wait/7-1` fork, and `../../../fixtures/continuation-semaphores.c`
covers what they test.
