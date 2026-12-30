/*
 * What a program says that was started by one with flags for SIGCHLD. Each program that uses this includes <signal.h> and names
 * `fork()` itself: the build looks for both in the `.c`.
 */
#include "common.h"

static void nothing(int signal) {}
/* The next program is this one again, with the argument "after". */
static inline void set_child_flags(const char *what) {
  if (strcmp(what, "wait") == 0) handle(SIGCHLD, nothing, 0, SA_NOCLDWAIT);
  if (strcmp(what, "stop") == 0) handle(SIGCHLD, nothing, 0, SA_NOCLDSTOP);
  if (strcmp(what, "ignored") == 0) signal(SIGCHLD, SIG_IGN);
}
static inline void say_what_is_left(void) {
  struct sigaction now;
  sigaction(SIGCHLD, NULL, &now);
  printf("SIGCHLD: %s, ", now.sa_handler == SIG_IGN ? "ignored" : now.sa_handler == SIG_DFL ? "default" : "handled");
  printf("flags %d\n", (now.sa_flags & (SA_NOCLDWAIT | SA_NOCLDSTOP)) != 0);
  pid_t child = checked(fork());
  if (child == 0) _exit(3);
  printf("a child: %s\n", news_of(child));

  if (now.sa_handler == SIG_IGN) return;
  sigset_t set = set_of(SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  child = checked(fork());
  if (child == 0)
    for (;;) pause();
  send_to(child, SIGSTOP);
  printf("another one: %s, ", stop_of(child));
  printf("SIGCHLD waits: %d\n", is_pending(SIGCHLD));
  send_to(child, SIGKILL);
  news_of(child);
}
