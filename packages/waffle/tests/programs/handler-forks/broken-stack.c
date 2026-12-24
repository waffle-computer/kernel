/* broken-stack: forks in a signal handler after it has broken the place where its stack is saved. */
#include "../signals/common.h"
#include "saved-stack.h"

static void forks(int signal) {
  if (fork() == 0) _exit(0);
}
static void fork_in_handler(void) {
  handle(SIGUSR1, forks, 0, 0);
  break_saved_stack();
  raise(SIGUSR1);
}
int main(void) {
  begin();
  say_whether_all_end(fork_in_handler);
  return 0;
}
