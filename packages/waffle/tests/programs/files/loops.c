/* A path may lead through 40 links and no more. */
#define _GNU_SOURCE 1
#include "files.h"
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;

/* A path that Linux walks twice, because something changed on the way, has the links of both walks counted. So there the
   paths that have to work stay far below the limit. */
#ifdef __wasi__
enum { ENOUGH = 40 };
#else
enum { ENOUGH = 20 };
#endif
enum { TOO_MANY = 41, HALF = ENOUGH / 2 };

/* `NAME` leads to `NAME.1`, and so on. The last of these links leads to the target. */
static void chain(const char *name, int count, const char *target) {
  char from[32], to[32];
  snprintf(from, sizeof from, "%s", name);
  for (int at = 1; at < count; at++) {
    snprintf(to, sizeof to, "%s.%d", name, at);
    must(symlink(to, from) == 0, from);
    memcpy(from, to, sizeof from);
  }
  must(symlink(target, from) == 0, from);
}

static void at_most(void) {
  put("file", "text");
  MUST(mkdir("dir", 0755) == 0);
  put("dir/file", "below");
  chain("f1", ENOUGH, "file");
  chain("f0", TOO_MANY, "file");
  chain("d1", ENOUGH, "dir");
  chain("d0", TOO_MANY, "dir");
  show("f1");
  show("f0");
  show("d1/file");
  show("d0/file");
  show("d1/../file");
  show("d0/../file");
  OPEN("d1/", O_RDONLY | O_DIRECTORY);
  OPEN("d0/", O_RDONLY | O_DIRECTORY);
  lstats("f0");
  lstats("d1/file");
  lstats("d0/file");
  OPEN("f1", O_WRONLY | O_CREAT);
  OPEN("f0", O_WRONLY | O_CREAT);
  TRY(truncate("f0", 0));
  TRY(chmod("f0", 0600));
  TRY(access("f0", F_OK));
}
/* All links on the way count together, also those behind an open folder. */
static void together(void) {
  put("file", "text");
  MUST(mkdir("dir", 0755) == 0);
  put("dir/file", "below");
  chain("a0", HALF, "dir");
  chain("b1", ENOUGH - HALF, "dir");
  chain("b0", TOO_MANY - HALF, "dir");
  show("a0/../b1/file");
  show("a0/../b0/file");
  int fd = open("dir", O_RDONLY | O_DIRECTORY);
  MUST(fchdir(fd) == 0);
  chain("c0", ENOUGH, "file");
  chain("one-more", TOO_MANY - ENOUGH, "/work/dir/c0");
  show("c0");
  show("one-more");
  show_at(fd, "c0");
  show_at(fd, "one-more");
}
static void circles(void) {
  char target[8] = "";
  MUST(symlink("b", "a") == 0 && symlink("a", "b") == 0 && symlink("self/x", "self") == 0);
  stats("a");
  OPEN("b", O_RDONLY);
  OPEN("a", O_WRONLY | O_CREAT);
  OPEN("a", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("a", O_RDONLY | O_NOFOLLOW);
  OPEN("a/x", O_RDONLY);
  OPEN("self", O_RDONLY);
  OPEN("a/", O_RDONLY);
  TRY(mkdir("a/x", 0755));
  TRY(chdir("a"));
  lstats("a");
  COUNT(readlink("a", target, 7));
  puts(target);
  TRY(rename("a", "c"));
  stats("b");
  TRY(unlink("b"));
  TRY(unlink("c"));
}
/* The same for the program that is started: `program`, a copy of this one. */
static void starting(void) {
  static const char *const names[] = {"p1", "p0"};
  chain("p1", ENOUGH, "program");
  chain("p0", TOO_MANY, "program");
  fflush(stdout);
  for (int at = 0; at < 2; at++) {
    pid_t child;
    char *argv[] = {(char *)names[at], "arrived", NULL};
    int status = 0;
    fflush(stdout);
    int error = posix_spawn(&child, names[at], NULL, NULL, argv, environ);
    if (error == 0) MUST(waitpid(child, &status, 0) == child);
    printf("spawn %s: %s, status %d\n", names[at], error ? error_name(error) : "ok", status);
  }
  char *argv[] = {"p0", NULL};
  execv("p0", argv);
  printf("exec p0: %s\n", error_name(errno));
}
static void arrived(void) { puts("arrived"); }

SCENES({"at-most", at_most}, {"together", together}, {"circles", circles}, {"starting", starting}, {"arrived", arrived})
