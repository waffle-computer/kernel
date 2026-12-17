#define _GNU_SOURCE
#include "fixture.h"
#include <signal.h>

// Nothing here installs a handler, so only pthread_sigmask links libc's signal support.
static pthread_t main_id;

static void *waits(void *arg) {
  // Main has exited with both signals unblocked, so from here this thread's mask decides.
  join(main_id);
  sigset_t set, pending;
  int signal = 0;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGUSR1) && !sigaddset(&set, SIGTERM));
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &set, NULL));
  REQUIRE(!kill(getpid(), SIGTERM) && !kill(getpid(), SIGUSR1));
  REQUIRE(!sigdelset(&set, SIGTERM) && !sigwait(&set, &signal) && !sigpending(&pending));
  say("waited for SIGUSR1: %d, SIGTERM pending: %d\n", signal == SIGUSR1,
      sigismember(&pending, SIGTERM));
  return arg;
}

int main(void) {
  main_id = pthread_self();
  start(waits, NULL);
  pthread_exit(NULL);
}
