/* broken-stack WHO: the first thread or another one forks after it has broken the place where its stack is saved. */
#include <pthread.h>
#include "common.h"
#include "../handler-forks/saved-stack.h"

static void *sleeps(void *unused) {
  for (;;) pause();
}
static void *forks(void *unused) {
  break_saved_stack();
  if (fork() == 0) _exit(0);
  _exit(0);
}
static void first_forks(void) {
  start(sleeps, NULL);
  forks(NULL);
}
static void other_forks(void) {
  start(forks, NULL);
  sleeps(NULL);
}
int main(int count, char **args) {
  begin();
  say_whether_all_end(strcmp(args[1], "first") == 0 ? first_forks : other_forks);
  return 0;
}
