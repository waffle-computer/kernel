/*
 * A program that stops itself does nothing more before it goes on, and doesn't end either. With an argument the stop
 * waits first, and comes when the program lets it through.
 */
#include "common.h"
#include <signal.h>

enum { ROUNDS = 100 };

static void stop_now(int round) {
  if (round % 2) kill(getpid(), SIGSTOP);
  else raise(SIGSTOP);
}
static void let_a_stop_through(int round) {
  setpgid(0, 0); /* In a group that nobody looks after SIGTSTP does nothing. */
  sigset_t set = set_of(SIGTSTP);
  sigprocmask(SIG_BLOCK, &set, NULL);
  if (round % 2) kill(getpid(), SIGTSTP);
  else raise(SIGTSTP);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
}

int main(int count, char **args) {
  begin();
  int waits = count > 1;
  int stopped = 0;
  for (int round = 0; round < ROUNDS; round++) {
    pid_t child = checked(fork());
    if (child == 0) {
      if (waits) let_a_stop_through(round);
      else stop_now(round);
      _exit(0);
    }
    if (!is_stop(news_of(child))) continue;
    stopped++;
    send_to(child, SIGKILL);
    waitpid(child, NULL, 0);
  }
  printf("stopped %d of %d\n", stopped, ROUNDS);
  return 0;
}
