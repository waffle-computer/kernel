/* A program may close or replace every descriptor that it began with. Its paths go on. */
#define _GNU_SOURCE 1
#include "files.h"
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;
enum { FIRST = 3, LAST = 16 };

static void paths(const char *when) {
  printf("%s: %d%d%d\n", when, access("/work/file", F_OK) == 0, access("file", F_OK) == 0,
         access("../work/dir/../file", F_OK) == 0);
}
static void begin(void) {
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0);
}
static void closed(void) {
  begin();
  for (int fd = FIRST; fd < LAST; fd++) close(fd);
  paths("closed");
  int fd = open("/work/file", O_RDONLY);
  printf("the first free number is %d\n", fd);
  TRY(chdir("/work/dir"));
  show("../file");
  TRY(chdir("/"));
  show("work/file");
}
static void replaced(void) {
  begin();
  int file = open("file", O_RDONLY);
  for (int fd = FIRST; fd < LAST; fd++)
    if (fd != file) must(dup2(file, fd) == fd, "dup2");
  paths("replaced");
  char text = 0;
  COUNT(pread(LAST - 1, &text, 1, 0));
  int dir = open("dir", O_RDONLY | O_DIRECTORY);
  for (int fd = FIRST; fd < LAST; fd++) must(dup2(dir, fd) == fd, "dup2");
  paths("replaced by a folder");
  put("dir/inside", "x");
  TRY(faccessat(FIRST, "inside", F_OK, 0));
  TRY(faccessat(FIRST, "file", F_OK, 0));
}
static void handed_on(void) {
  begin();
  for (int fd = FIRST; fd < LAST; fd++) fcntl(fd, F_SETFD, FD_CLOEXEC);
  paths("marked");
  fflush(stdout);
  char *argv[] = {"cat", "/work/file", "file", NULL};
  pid_t child;
  int status = 0, error = posix_spawnp(&child, "cat", NULL, NULL, argv, environ);
  errno = error;
  MUST(error == 0 && waitpid(child, &status, 0) == child);
  printf("\ncat ended with %d\n", status);
}

SCENES({"closed", closed}, {"replaced", replaced}, {"handed-on", handed_on})
