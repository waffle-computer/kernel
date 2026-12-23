/* A fork has the handlers and the mask of its parent, but not the signals that wait. What it changes is its own. */
#include "common.h"
#include <signal.h>

static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }
static void say(const char *who) {
  struct sigaction one, other;
  sigset_t mask;
  sigaction(SIGUSR1, NULL, &one);
  sigaction(SIGTTIN, NULL, &other);
  sigprocmask(SIG_BLOCK, NULL, &mask);
  printf("%s: handler %d, SIGTTIN ignored %d, blocked %d, pending %d\n", who, one.sa_handler == count,
         other.sa_handler == SIG_IGN, sigismember(&mask, SIGUSR1), is_pending(SIGUSR1));
}

int main(void) {
  begin();
  sigset_t set = set_of(SIGUSR1);
  signal(SIGUSR1, count);
  signal(SIGTTIN, SIG_IGN);
  sigprocmask(SIG_BLOCK, &set, NULL);
  raise(SIGUSR1);
  kill(getpid(), SIGUSR1);
  pid_t child = checked(fork());
  if (child == 0) {
    say("the fork");
    sigprocmask(SIG_UNBLOCK, &set, NULL);
    printf("its handler ran %d times\n", (int)runs);
    raise(SIGUSR1);
    printf("then %d times\n", (int)runs);
    signal(SIGUSR1, SIG_DFL);
    signal(SIGTTIN, SIG_DFL);
    say("the fork at last");
    _exit(0);
  }
  waitpid(child, NULL, 0);
  say("the parent");
  return 0;
}
