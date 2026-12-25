/* The dispatcher leaves the signal for later, as that of the C library does while it holds a lock. No call ends for it. On Linux it is blocked. */
#include "untaken.h"

#ifdef __wasi__
__attribute__((export_name("__waffle_signal_dispatch"))) int32_t leaves(void) { return 0; }
static void begin(void) { proc_signal(SIGALRM, HANDLE); }
#else
static void begin(void) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGALRM);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
#endif
