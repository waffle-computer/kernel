/* The library of `spawns.c`. */
#include "library.h"
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>

extern char **environ;

static void start(void) {
  char *words[] = {"sh", "-c", "echo from a child; exit 3", 0};
  pid_t child;
  int status;
  if (posix_spawnp(&child, "sh", 0, 0, words, environ) || waitpid(child, &status, 0) != child) return;
  printf("it ended with %d\n", WEXITSTATUS(status));
}
static const struct plugin plugin = {"starter", 0, start};
__attribute__((constructor)) static void construct(void) { plugin_register(&plugin); }
