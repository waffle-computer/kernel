/* Signals that wait when a second thread starts another program in place of this one. */
#include "threads.h"
#include <pthread.h>
#include <signal.h>

static char *program;
static sigset_t chosen;
static void handler(int signal) { puts("the old handler ran"); }

static void replace(void) {
  extern char **environ;
  char *args[] = {program, "after", NULL};
  execve(program, args, environ);
  puts("exec failed");
}
static void unblock_and_replace(void) {
  sigset_t none;
  sigemptyset(&none);
  pthread_sigmask(SIG_SETMASK, &none, NULL);
  replace();
}
static void say(const char *what) {
  printf("%s: TERM %d, TSTP %d\n", what, is_pending(SIGTERM), is_pending(SIGTSTP));
}
/* It has the pending signals of the process and the mask of the thread that started it. */
static void after(void) {
  say("the new program has");
  sigprocmask(SIG_UNBLOCK, &chosen, NULL);
  rest(20); /* That a stop holds at once is a matter of its own, in stop-at-once.c. */
  puts("it goes on");
}

int main(int count, char **args) {
  begin();
  program = path_of(args[0]);
  chosen = both_of(SIGTERM, SIGTSTP);
  const char *scene = args[1];
  if (strcmp(scene, "after") == 0) {
    after();
    return 0;
  }
  sigprocmask(SIG_BLOCK, &chosen, NULL);
  struct helper helper = {0};
  begin_helper(&helper);
  if (strcmp(scene, "caught") == 0) {
    signal(SIGTERM, handler);
    signal(SIGTSTP, handler);
  }
  if (strcmp(scene, "own") == 0) {
    raise(SIGTERM);
    raise(SIGTSTP);
  } else {
    if (strcmp(scene, "stop") != 0) kill(getpid(), SIGTERM);
    kill(getpid(), SIGTSTP);
  }
  say("the old program has");
  ask(&helper, strcmp(scene, "own") == 0 ? unblock_and_replace : replace);
  return 1;
}
