/* A stop with a handler waits while the program starts another one. The new one has the default, and stops. For `watch -c`. */
#include "common.h"
#include <signal.h>

enum { LINE = 3 };
static void handler(int signal) { puts("the old handler ran"); }
static void say(const char *who) {
  struct sigaction now;
  sigset_t mask;
  sigaction(SIGTSTP, NULL, &now);
  sigprocmask(SIG_BLOCK, NULL, &mask);
  printf("%s: handler %d, blocked %d, pending %d\n", who, now.sa_handler != SIG_DFL, sigismember(&mask, SIGTSTP),
         is_pending(SIGTSTP));
}

int main(int count, char **args) {
  begin();
  sigset_t set = set_of(SIGTSTP);
  if (count > 1) {
    say("the new program");
    sigprocmask(SIG_UNBLOCK, &set, NULL);
    /* It ends only when its parent has seen that it goes on. */
    return hear(LINE) == 'g' ? 42 : 94;
  }
  char *next[] = {path_of(args[0]), "after", NULL};
  signal(SIGTSTP, handler);
  sigprocmask(SIG_BLOCK, &set, NULL);
  kill(getpid(), SIGTSTP);
  int result = execv("/work/nothing", next);
  printf("a program that isn't there: %d %s\n", result, error_name(errno));
  say("the old one");
  execv(next[0], next);
  return 1;
}
