/*
 * A program that a page brings: it says how it was called, and with `wait` it stays until somebody ends it. `unlink` takes a name away,
 * and ends well whatever comes of it.
 */
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc > 2 && strcmp(argv[1], "unlink") == 0) return unlink(argv[2]), 0;
  for (int i = 0; i < argc; i++) printf("%s%s", i ? " " : "", argv[i]);
  puts("");
  fflush(stdout);
  if (argc > 1 && strcmp(argv[1], "wait") == 0)
    for (;;) sleep(1);
  return 0;
}
