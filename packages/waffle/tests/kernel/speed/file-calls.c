/* Calls about one file in a loop, so that the calls are what takes the time. file-calls stat|read TURNS PATH */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { SMALL = 64 };

static int stats(int turns, const char *path) {
  struct stat found;
  for (int i = 0; i < turns; i++)
    if (stat(path, &found) != 0) return 1;
  return found.st_size == 0;
}

static int reads(int turns, const char *path) {
  char bytes[SMALL];
  int file = open(path, O_RDONLY);
  if (file < 0) return 1;
  for (int i = 0; i < turns; i++)
    if (pread(file, bytes, SMALL, 0) != SMALL) return 1;
  return close(file);
}

int main(int count, char **words) {
  if (count != 4) return 2;
  int turns = atoi(words[2]);
  int failed = strcmp(words[1], "stat") == 0 ? stats(turns, words[3]) : reads(turns, words[3]);
  if (failed) return perror(words[3]), 1;
  return printf("%d\n", turns) < 0;
}
