/* A signal that nobody handles, and whose default is to do nothing, doesn't end a wait. Nor does one that is ignored or blocked. */
#include "sender.h"
#include <signal.h>

enum { WAITS_MS = 60 };
static void nothing(int signal) {}

static void block(int signal, int how) {
  sigset_t set = set_of(signal);
  sigprocmask(how, &set, NULL);
}
static void as_it_is(int signal_number) {}
static void ignored(int signal_number) { signal(signal_number, SIG_IGN); }
/* With a handler, which doesn't run. */
static void ran(int signal) { puts("a blocked signal ran its handler"); }
static void blocked(int signal_number) {
  handle(signal_number, ran, 0, 0);
  block(signal_number, SIG_BLOCK);
}
/* It waited while it had a handler, and nothing is left of it. */
static void back_to_default(int signal_number) {
  handle(signal_number, nothing, 0, 0);
  block(signal_number, SIG_BLOCK);
  kill(getpid(), signal_number);
  signal(signal_number, SIG_DFL);
  block(signal_number, SIG_UNBLOCK);
}

static const struct {
  const char *what;
  int signal;
  void (*prepare)(int signal);
} ways[] = {
    {"SIGCHLD", SIGCHLD, as_it_is},
    {"SIGURG", SIGURG, as_it_is},
    {"SIGWINCH", SIGWINCH, as_it_is},
    {"SIGCONT", SIGCONT, as_it_is},
    {"SIGCHLD after a handler", SIGCHLD, back_to_default},
    {"SIGURG after a handler", SIGURG, back_to_default},
    {"SIGWINCH after a handler", SIGWINCH, back_to_default},
    {"SIGCONT after a handler", SIGCONT, back_to_default},
    {"an ignored SIGUSR1", SIGUSR1, ignored},
    {"a blocked SIGTERM", SIGTERM, blocked},
};
/* The signals come all the time, before the wait and during it. The child does its part only after the wait for it can begin. */
static void try(int at) {
  ways[at].prepare(ways[at].signal);
  int line[2], go[2];
  char byte;
  pipe(line);
  pipe(go);
  pid_t child = checked(fork());
  if (child == 0) {
    close(go[1]);
    hear(go[0]);
    rest(WAITS_MS);
    tell(line[1], 'x');
    hear(go[0]);
    rest(WAITS_MS);
    _exit(3);
  }
  please(OFTEN, ways[at].signal);
  int result = poll(NULL, 0, WAITS_MS);
  printf("%s: poll %d%s", ways[at].what, result, result < 0 ? error_name(errno) : "");
  struct timespec time = {0, WAITS_MS * MS_NS};
  result = nanosleep(&time, NULL);
  printf(", nanosleep %d%s", result, result < 0 ? error_name(errno) : "");
  tell(go[1], 'g');
  result = (int)read(line[0], &byte, 1);
  printf(", read %d%s", result, result < 0 ? error_name(errno) : "");
  tell(go[1], 'g');
  result = waitpid(child, NULL, 0);
  printf(", waitpid %s\n", result == child ? "the child" : error_name(errno));
  enough();
  close(line[0]);
  close(line[1]);
  close(go[0]);
  close(go[1]);
}

int main(void) {
  begin_sender();
  for (int at = 0; at < 10; at++) try(at);
  return 0;
}
