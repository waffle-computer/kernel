// A program from outside: no copy of anything in the system image, and without fork or threads.
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "spin")) for (volatile unsigned i = 0;; i++);
  printf("plain %s\n", argc > 1 ? argv[1] : "");
  return argc > 2;
}
