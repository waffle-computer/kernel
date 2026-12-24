/*
 * Two programs are started by a link that somebody moves from one to the other all the time. Each start is one of the two, and
 * afterwards each file is still started as the program that is in it. The files are new in each round, so nobody knows them yet.
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { ROUNDS = 40, STARTS = 4, FIRST = 11, SECOND = 12, MOST_BYTES = 1 << 22 };
extern char **environ;
static char bytes[MOST_BYTES];

static void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  exit(1);
}
static int must(int result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}
static void copy(const char *from, const char *to) {
  int in = must(open(from, O_RDONLY), from), length = 0, count;
  while ((count = must(read(in, bytes + length, sizeof bytes - length), "read")) > 0) length += count;
  close(in);
  unlink(to);
  int out = must(open(to, O_WRONLY | O_CREAT | O_EXCL, 0755), to);
  for (int at = 0; at < length; at += count) count = must(write(out, bytes + at, length - at), "write");
  close(out);
}
static pid_t start(char *path) {
  pid_t child;
  char *args[] = {path, NULL};
  errno = posix_spawn(&child, path, NULL, NULL, args, environ);
  if (errno != 0) give_up(path);
  return child;
}
static int end_of(pid_t child) {
  int status;
  must(waitpid(child, &status, 0), "waitpid");
  return WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status);
}
static void point_to(const char *target) {
  must(symlink(target, "next"), "symlink");
  must(rename("next", "link"), "rename");
}
static pid_t start_moving(void) {
  pid_t child = must(fork(), "fork");
  if (child != 0) return child;
  for (;;) {
    point_to("second");
    point_to("first");
  }
}
static void tell(const char *what, int wrong) { printf("%s: %s\n", what, wrong == 0 ? "right" : "wrong"); }

int main(void) {
  int by_link = 0, by_name = 0, removed = 0;
  for (int round = 0; round < ROUNDS; round++) {
    copy("/tests/exec/one-file-first", "first");
    copy("/tests/exec/one-file-second", "second");
    unlink("next");
    point_to("first");
    pid_t moving = start_moving();
    for (int i = 0; i < STARTS; i++) {
      int end = end_of(start("./link"));
      by_link += end != FIRST && end != SECOND;
    }
    kill(moving, SIGKILL);
    end_of(moving);
    by_name += end_of(start("./first")) != FIRST;
    by_name += end_of(start("./second")) != SECOND;
    pid_t last = start("./first");
    unlink("first");
    removed += end_of(last) != FIRST;
  }
  tell("a link that moves leads to one of the two", by_link);
  tell("each file is started as what is in it", by_name);
  tell("a file that is removed after the start", removed);
  return 0;
}
