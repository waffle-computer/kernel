/* A send to an end that has gone: SIGPIPE, by what the program does with that signal. */
#include "common.h"
#include <signal.h>

static volatile sig_atomic_t handled;
static void on_pipe(int signal) { handled++; }
static int is_waiting(void) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, SIGPIPE);
}
static void gone(const char *kind, int ends[2]) {
  connection(kind, ends);
  shutdown(ends[0], SHUT_WR);
}
static void quietly(const char *kind, const char *how) {
  int ends[2];
  gone(kind, ends);
  printf("%s: send %s, ", how, answer(send(ends[0], "x", 1, 0)));
  printf("write %s, ", answer(write(ends[0], "x", 1)));
  printf("handled %d, waiting %d, ", (int)handled, is_waiting());
  handled = 0;
  printf("with MSG_NOSIGNAL %s, ", answer(send(ends[0], "x", 1, MSG_NOSIGNAL)));
  printf("handled %d\n", (int)handled);
}

int main(int count, char **args) {
  begin();
  const char *kind = args[1];
  signal(SIGPIPE, SIG_IGN);
  quietly(kind, "ignored");
  signal(SIGPIPE, on_pipe);
  quietly(kind, "caught");
  signal(SIGPIPE, SIG_DFL);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGPIPE);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    sigprocmask(SIG_BLOCK, &set, NULL);
    quietly(kind, "blocked");
    fflush(stdout);
    sigprocmask(SIG_UNBLOCK, &set, NULL);
    _exit(1);
  }
  printf("and unblocked: %s, ", end_of(child));
  fflush(stdout);
  child = must(fork(), "fork");
  if (child == 0) {
    int ends[2];
    gone(kind, ends);
    send(ends[0], "x", 1, MSG_NOSIGNAL);
    send(ends[0], "x", 1, 0);
    _exit(1);
  }
  printf("by default: %s\n", end_of(child));
  return 0;
}
