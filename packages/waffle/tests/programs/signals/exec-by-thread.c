/* Signals that wait when a second thread starts another program in place of this one. */
#include "threads.h"
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>

static char *program, *next = "after";
static sigset_t chosen;
static void handler(int signal) { puts("the old handler ran"); }

static void replace(void) {
  extern char **environ;
  char *args[] = {program, next, NULL};
  execve(program, args, environ);
  puts("exec failed");
}
static void unblock_and_replace(void) {
  sigset_t none;
  sigemptyset(&none);
  pthread_sigmask(SIG_SETMASK, &none, NULL);
  replace();
}
static void send_twice_and_replace(void) {
  raise(SIGTERM);
  kill(getpid(), SIGTERM);
  replace();
}
/* The first thread sends itself signals without pause, also once it has to leave. They are nobody else's. */
static atomic_int raised;
static void *replace_meanwhile(void *nothing) {
  while (raised < 3) sched_yield();
  unblock_and_replace();
  exit(1);
}
static void raise_until_replaced(void) {
  pthread_t other;
  pthread_create(&other, NULL, replace_meanwhile, NULL);
  for (;; raised++) {
    raise(SIGTERM);
    raise(SIGTSTP);
  }
}
static void say(const char *what) {
  printf("%s: TERM %d, TSTP %d\n", what, is_pending(SIGTERM), is_pending(SIGTSTP));
}
/* One waits for the thread and one for the process, and the new program can take both. */
static void take_all(void) {
  const struct timespec none = {0, 0};
  int taken = 0;
  while (sigtimedwait(&chosen, NULL, &none) == SIGTERM) taken++;
  printf("the new program takes SIGTERM %d times\n", taken);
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
  if (strcmp(scene, "take") == 0) {
    take_all();
    return 0;
  }
  sigprocmask(SIG_BLOCK, &chosen, NULL);
  if (strcmp(scene, "raises") == 0) raise_until_replaced();
  struct helper helper = {0};
  begin_helper(&helper);
  if (strncmp(scene, "twice", 5) == 0) {
    next = "take";
    if (strcmp(scene, "twice") == 0) ask(&helper, send_twice_and_replace);
    send_twice_and_replace();
  }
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
