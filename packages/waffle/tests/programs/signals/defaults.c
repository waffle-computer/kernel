/*
 * What each signal does to a program. The argument says how it comes: another process sends it, the program raises it
 * itself, it has a handler, or it is ignored.
 */
#include "common.h"
#include <signal.h>

enum { LAST = 31, WENT_ON = 7 };
enum way { SENT, RAISED, HANDLED, IGNORED, WAYS };
static const char *const names[WAYS] = {"sent", "raised", "handled", "ignored"};

static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }

static void target(int signal_number, enum way way, int ready, int hold) {
  setpgid(0, 0);
  if (way == HANDLED) signal(signal_number, count);
  if (way == IGNORED) signal(signal_number, SIG_IGN);
  tell(ready, 'r');
  if (way == RAISED) raise(signal_number);
  hear(hold);
  _exit(WENT_ON + runs);
}

static int stops(int signal, enum way way) {
  return signal == SIGSTOP || (way <= RAISED && (signal == SIGTSTP || signal == SIGTTIN || signal == SIGTTOU));
}
static const char *try(int signal, enum way way) {
  static char text[32];
  int ready[2], hold[2];
  pipe(ready);
  pipe(hold);
  pid_t child = checked(fork());
  if (child == 0) {
    close(hold[1]);
    target(signal, way, ready[1], hold[0]);
  }
  close(ready[1]);
  close(hold[0]);
  hear(ready[0]);
  if (way != RAISED) send_to(child, signal);
  /* A stop has to be seen before the child gets what it reads. */
  if (!stops(signal, way)) close(hold[1]);
  strcpy(text, news_of(child));
  if (stops(signal, way)) close(hold[1]);
  close(ready[0]);
  if (strncmp(text, "stopped", 7) == 0) {
    send_to(child, SIGKILL);
    waitpid(child, NULL, 0);
  }
  return text;
}

int main(int amount, char **args) {
  begin();
  enum way way = 0;
  while (way < WAYS - 1 && strcmp(names[way], args[1]) != 0) way++;
  pid_t leader = checked(fork());
  if (leader != 0) {
    news_of(leader);
    return 0;
  }
  /* The groups of the children need a parent in the same session, or no signal but SIGSTOP stops them. */
  setsid();
  for (int signal = 1; signal <= LAST; signal++) printf("%d: %s\n", signal, try(signal, way));
  return 0;
}
