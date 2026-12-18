# Named semaphores in CPython

`sem_open`, `sem_unlink`, `sem_close` and the waits on a named semaphore work across threads, `fork`
and `exec`. The largest known user of them, CPython's `multiprocessing`, is not checked yet: no CPython
build for Waffle has the module.

- **Module.** CPython's `configure.ac` lists `_multiprocessing` and `_posixsubprocess` as not
  available on WASI, so the CPython 3.15.2 build in
  [`build-recipes`](https://github.com/waffle-computer/build-recipes) leaves both out.
- **libc.** That build links a libc from before `sem_unlink`, and `configure` needs `sem_unlink`
  for the module. It also assumes a broken `sem_getvalue` in a cross build unless
  `ac_cv_broken_sem_getvalue=no` is set.
- **Fork.** That build is not linked for `fork`. `multiprocessing` needs `fork`, or a working
  `_posixsubprocess` for its `spawn` and `forkserver` methods.

To do, in `build-recipes`: take a runtime with libc 0.4.30 or later, enable both modules, link the
interpreter for `fork`, and run a program that shares a `Lock`, a `Semaphore` and a `Queue` between
processes. Compare its output with Linux. Fix what it finds in the kernel or in libc, not in CPython.
