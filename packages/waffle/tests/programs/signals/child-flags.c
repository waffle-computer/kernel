/*
 * SA_NOCLDWAIT and SA_NOCLDSTOP end with the program that set them. The next one can wait for the children
 * that `fork()` gives it.
 */
#include "child-flags.h"
#include <signal.h>
#include <spawn.h>

int main(int count, char **args) {
  extern char **environ;
  begin();
  const char *way = args[1];
  if (strcmp(way, "after") == 0) {
    say_what_is_left();
    return 0;
  }
  char *next[] = {path_of(args[0]), "after", NULL};
  set_child_flags(args[2]);
  if (strcmp(way, "exec") == 0) {
    execv(next[0], next);
    return 1;
  }
  pid_t child;
  started(posix_spawn(&child, next[0], NULL, NULL, next, environ));
  /* With SA_NOCLDWAIT here this waits too, and then there is no child. */
  news_of(child);
  return 0;
}
