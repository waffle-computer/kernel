/* What is larger than the window of a lane: an append is still one piece, and a program starts with long lists of arguments. */
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

enum { RECORD = 300000, ROUNDS = 12, NAME = 40 };
extern char **environ;
static char record[RECORD];

static int fail(const char *what, int error) {
  printf("%s: %s\n", what, strerror(error));
  return 1;
}
/* Comes back once both programs are here. */
static int meet(void) {
  struct stat here = {0};
  int fd = open("here", O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (fd < 0 || write(fd, "x", 1) != 1) return fail("here", errno);
  while (here.st_size < 2) {
    if (fstat(fd, &here) != 0) return fail("fstat", errno);
    usleep(100);
  }
  return 0;
}
/* Many records of one letter. */
static int append(const char *path, char letter) {
  int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (fd < 0) return fail(path, errno);
  memset(record, letter, sizeof record);
  if (meet() != 0) return 1;
  for (int i = 0; i < ROUNDS; i++)
    if (write(fd, record, sizeof record) != RECORD) return fail("write", errno);
  return 0;
}
/* A record that another one has cut has a length of its own. */
static int look(const char *path) {
  int fd = open(path, O_RDONLY), records = 0, torn = 0;
  if (fd < 0) return fail(path, errno);
  for (ssize_t got; (got = read(fd, record, sizeof record)) > 0; records++)
    torn += got != RECORD || memcmp(record, record + 1, RECORD - 1) != 0;
  printf("%d records, %d torn\n", records, torn);
  return 0;
}
static int start(const char *self, int names) {
  char **argv = calloc(names + 3, sizeof *argv);
  argv[0] = (char *)self;
  argv[1] = "count";
  for (int i = 0; i < names; i++) {
    argv[i + 2] = malloc(NAME + 1);
    snprintf(argv[i + 2], NAME + 1, "%0*d", NAME, i);
  }
  pid_t child;
  int error = posix_spawnp(&child, self, NULL, NULL, argv, environ), status = 0;
  if (error) return fail("posix_spawn", error);
  waitpid(child, &status, 0);
  return WEXITSTATUS(status);
}
static int count(int names, char **argv) {
  int right = 0;
  for (int i = 0; i < names; i++) right += strlen(argv[i]) == NAME && atoi(argv[i]) == i;
  printf("%d names, %d right\n", names, right);
  return 0;
}
int main(int argc, char **argv) {
  const char *what = argv[1];
  if (!strcmp(what, "append")) return append(argv[2], *argv[3]);
  if (!strcmp(what, "look")) return look(argv[2]);
  if (!strcmp(what, "start")) return start(argv[0], atoi(argv[2]));
  return count(argc - 2, argv + 2);
}
