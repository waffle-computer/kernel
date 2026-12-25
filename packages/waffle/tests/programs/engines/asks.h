/*
 * What the engine of a language asks the kernel itself. A program with this file isn't prepared for the kernel, so nothing
 * else stops its loops. `<signal.h>` would bring the C library's dispatcher along, which takes signals between two calls.
 */
#include <unistd.h>

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("signal"))) int proc_signal(int signal, int mode);
__attribute__((import_module("runtime_proc"), import_name("kill"))) int proc_kill(int pid, int signal);
enum { MINE = 10, TAKE = 0, HANDLE = 2, CHECK_FATAL = 4 };

/* Doesn't come back when a signal has ended the program. */
static inline void ask_whether_to_stop(void) { proc_signal(0, CHECK_FATAL); }
/* Sends the program a signal, which waits until the program takes it. */
static void send_signal(void) {
  proc_signal(MINE, HANDLE);
  proc_kill(getpid(), MINE);
}
static int take_signal(void) { return proc_signal(0, TAKE); }
#else
#include <signal.h>
#include <time.h>
static inline void ask_whether_to_stop(void) {}
static void send_signal(void) {
  sigset_t mine;
  sigemptyset(&mine);
  sigaddset(&mine, SIGUSR1);
  sigprocmask(SIG_BLOCK, &mine, 0);
  raise(SIGUSR1);
}
static int take_signal(void) {
  sigset_t all;
  sigfillset(&all);
  struct timespec now = {0};
  int signal = sigtimedwait(&all, 0, &now);
  return signal < 0 ? 0 : signal;
}
#endif
