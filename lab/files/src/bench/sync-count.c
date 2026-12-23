// LD_PRELOAD: log every fsync/fdatasync a browser makes, with its time. Shows what flush() is.
// While the file that SYNC_HOLD names exists, none of them returns.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
static void note(const char *what, int fd, double ms) {
  const char *log = getenv("SYNC_LOG");
  if (!log) return;
  char link[64], path[512], line[700];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, path, sizeof path - 1);
  if (n < 0) n = 0;
  path[n] = 0;
  const char *tail = strlen(path) > 60 ? path + strlen(path) - 60 : path;
  int len = snprintf(line, sizeof line, "%d %s %.3f %s\n", getpid(), what, ms, tail);
  int out = open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
  if (out >= 0) { if (write(out, line, len)) {} close(out); }
}
static void hold(void) {
  const char *path = getenv("SYNC_HOLD");
  while (path && access(path, F_OK) == 0) usleep(20000);
}
#define WRAP(name) int name(int fd) { static int (*real)(int); if (!real) real = dlsym(RTLD_NEXT, #name); \
  struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a); hold(); int r = real(fd); clock_gettime(CLOCK_MONOTONIC, &b); \
  note(#name, fd, (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6); return r; }
WRAP(fsync) WRAP(fdatasync)
