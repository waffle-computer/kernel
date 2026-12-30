/* The same as child-flags.c when a second thread starts the next program, which calls `fork()`. */
#include "child-flags.h"
#include "threads.h"
#include <pthread.h>
#include <signal.h>

static char *program;
static void replace(void) {
  char *next[] = {program, "after", NULL};
  execv(program, next);
  puts("exec failed");
}

int main(int count, char **args) {
  begin();
  if (strcmp(args[1], "after") == 0) {
    say_what_is_left();
    return 0;
  }
  program = path_of(args[0]);
  set_child_flags(args[1]);
  struct helper helper = {0};
  begin_helper(&helper);
  ask(&helper, replace);
  return 1;
}
