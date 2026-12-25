/* No handler can run in this program. Each call that waits ends for the signal, which stays. On Linux a handler runs each time. */
#include "untaken.h"

#ifdef __wasi__
static void begin(void) { proc_signal(SIGALRM, HANDLE); }
#else
static void nothing(int signal) { (void)signal; }
static void begin(void) {
  struct sigaction action = {.sa_handler = nothing};
  sigaction(SIGALRM, &action, NULL);
}
#endif
