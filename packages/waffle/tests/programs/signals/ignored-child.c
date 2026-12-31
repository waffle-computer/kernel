/*
 * A parent that ignores SIGCHLD isn't sent one, also when it blocks it. Otherwise it would wait for a handler that comes later.
 * Each wait has a statement of its own, because C doesn't say which argument of a call comes first.
 */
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
  const char *news = stop_of(child);
  printf("%s: SIGCHLD waits: %d\n", news, is_pending(SIGCHLD));
  send_to(child, SIGCONT);
  news = continued(child);
  printf("%s: SIGCHLD waits: %d\n", news, is_pending(SIGCHLD));
  send_to(child, SIGKILL);
  news = news_of(child);
  printf("%s: SIGCHLD waits: %d\n", news, is_pending(SIGCHLD));
  return 0;
}
