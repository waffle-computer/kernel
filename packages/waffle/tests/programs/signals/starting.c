/* A signal for a program that has just been started, and may not run yet. */
#include "common.h"
#include <signal.h>
#include <spawn.h>

enum { ROUNDS = 10 };
static void round_of(int signal, int stops) {
  extern char **environ;
  char *args[] = {"sleep", "30", NULL};
  int right = 0;
  for (int at = 0; at < ROUNDS; at++) {
    pid_t child;
    started(posix_spawn(&child, "/usr/bin/sleep", NULL, NULL, args, environ));
    if (stops) {
      send_to(child, SIGSTOP);
      right -= strcmp(stop_of(child), "stopped by 19") != 0;
    }
    send_to(child, signal);
    send_to(child, SIGCONT);
    int status;
    waitpid(child, &status, 0);
    right += WIFSIGNALED(status) && WTERMSIG(status) == signal;
  }
  printf("%d%s: ended by it %d times\n", signal, stops ? " after a stop" : "", right);
}

int main(void) {
  begin();
  const int signals[] = {SIGINT, SIGKILL, SIGTERM};
  for (int at = 0; at < 3; at++) round_of(signals[at], 0);
  for (int at = 0; at < 3; at++) round_of(signals[at], 1);
  return 0;
}
