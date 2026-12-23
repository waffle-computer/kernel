/* A program that breaks. */
#include "common.h"
#include <signal.h>

int main(int count, char **args) {
  begin();
  no_core();
  if (count > 1 && strcmp(args[1], "early") != 0) fprintf(stderr, "%s\n", args[1]);
  puts("before");
  __builtin_trap();
}
