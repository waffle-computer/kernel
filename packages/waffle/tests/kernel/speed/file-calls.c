/* Calls about one file in a loop, so that the calls are what takes the time. file-calls stat|open|read TURNS PATH, file-calls write TURNS PATH KIB */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { SMALL = 64, KIB = 1024, ROOM = 1 << 20 };

static int stats(int turns, const char *path) {
  struct stat found;
  for (int i = 0; i < turns; i++)
    if (stat(path, &found) != 0) return 1;
  return found.st_size == 0;
}

static int opens(int turns, const char *path) {
  for (int i = 0; i < turns; i++) {
    int file = open(path, O_RDONLY);
    if (file < 0 || close(file) != 0) return 1;
  }
  return 0;
}

static int reads(int turns, const char *path) {
  char bytes[SMALL];
  int file = open(path, O_RDONLY);
  if (file < 0) return 1;
  for (int i = 0; i < turns; i++)
    if (pread(file, bytes, SMALL, 0) != SMALL) return 1;
  return close(file);
}

/* From the start again after each ROOM, so that the first time makes the file and all others write over it. */
static int writes(int turns, const char *path, int bytes) {
  char *from = malloc(bytes);
  int file = open(path, O_CREAT | O_RDWR | O_TRUNC, 0644);
  if (from == NULL || file < 0) return 1;
  memset(from, 'x', bytes);
  for (int i = 0; i < turns; i++) {
    if (i % (ROOM / bytes) == 0 && lseek(file, 0, SEEK_SET) != 0) return 1;
    if (write(file, from, bytes) != bytes) return 1;
  }
  return close(file);
}

static int calls(const char *kind, int turns, const char *path, int bytes) {
  if (strcmp(kind, "stat") == 0) return stats(turns, path);
  if (strcmp(kind, "open") == 0) return opens(turns, path);
  if (strcmp(kind, "write") == 0) return writes(turns, path, bytes);
  return reads(turns, path);
}

int main(int count, char **words) {
  if (count < 4) return 2;
  int turns = atoi(words[2]);
  int failed = calls(words[1], turns, words[3], count > 4 ? atoi(words[4]) * KIB : 0);
  if (failed) return perror(words[3]), 1;
  return printf("%d\n", turns) < 0;
}
