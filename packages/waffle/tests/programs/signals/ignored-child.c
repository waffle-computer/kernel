/* A parent that ignores SIGCHLD isn't sent one, also when it blocks it. Otherwise it would wait for a handler that comes later. */
#include "common.h"
#include <signal.h>

int main(void) {
  begin();
  sigset_t set = set_of(SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  signal(SIGCHLD, SIG_IGN);
  pid_t child = checked(fork());
  if (child == 0)
    for (;;) pause();
  send_to(child, SIGSTOP);
  printf("%s: SIGCHLD waits: %d\n", stop_of(child), is_pending(SIGCHLD));
  send_to(child, SIGCONT);
  printf("%s: SIGCHLD waits: %d\n", continued(child), is_pending(SIGCHLD));
  send_to(child, SIGKILL);
  printf("%s: SIGCHLD waits: %d\n", news_of(child), is_pending(SIGCHLD));
  return 0;
}
