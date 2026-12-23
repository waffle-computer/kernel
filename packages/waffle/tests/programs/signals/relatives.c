/* Whom a program may signal beside itself and its children. */
#include "common.h"
#include <signal.h>

static void ask(const char *whom, pid_t pid, int signal) {
  int result = send_to(pid, signal);
  printf("%s: %s\n", whom, result == 0 ? "sent" : error_name(errno));
}

int main(void) {
  begin();
  signal(SIGUSR1, SIG_IGN);
  int hold[2];
  pipe(hold);
  pid_t first = checked(fork());
  if (first == 0) {
    close(hold[1]);
    hear(hold[0]);
    _exit(0);
  }
  pid_t second = checked(fork());
  if (second == 0) {
    ask("0 to its parent", getppid(), 0);
    ask("0 to its sibling", first, 0);
    ask("SIGUSR1 to its parent", getppid(), SIGUSR1);
    ask("SIGTERM to its sibling", first, SIGTERM);
    _exit(0);
  }
  puts(news_of(second));
  close(hold[1]);
  puts(news_of(first));
  return 0;
}
