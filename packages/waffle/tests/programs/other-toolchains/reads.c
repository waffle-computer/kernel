// Prints the first line of each file that it is told, by a path or by the number of an open descriptor. The C library of the WASI
// SDK finds paths through the directories that are open when it starts, from descriptor 3 on.
#define OTHER_LIBRARY
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
  char line[256];
  for (int i = 1; i < argc; i++) {
    char *end;
    long fd = strtol(argv[i], &end, 10);
    FILE *file = *end ? fopen(argv[i], "r") : fdopen((int)fd, "r");
    if (!file || !fgets(line, sizeof line, file)) {
      printf("%s: %s\n", argv[i], strerror(errno));
      continue;
    }
    printf("%s: %s", argv[i], line);
  }
  return 0;
}
