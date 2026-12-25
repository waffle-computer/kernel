/* What the programs of this folder have in common. It comes first in each of them. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* Whole lines go out at once, so a fork copies none. */
static inline void begin(void) { setvbuf(stdout, NULL, _IOLBF, 0); }

static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {0, "ok"},           {EBADF, "EBADF"}, {EFAULT, "EFAULT"},   {EINVAL, "EINVAL"}, {EISDIR, "EISDIR"},
      {ENOTSUP, "ENOTSUP"}, {EPERM, "EPERM"}, {EPIPE, "EPIPE"},     {ESRCH, "ESRCH"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/* What a call says that answers -1 for an error. */
static inline const char *answer(long result) { return error_name(result < 0 ? errno : 0); }

/* What a read or a write of nothing says. */
static inline const char *moved(ssize_t count) {
  if (count < 0) return error_name(errno);
  return count == 0 ? "0" : "too much";
}

static inline void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(98);
}
static inline long must(long result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}
/* A number that no fork gave is -1, and a signal for -1 goes to everything. So every fork goes through this. */
static inline pid_t checked(pid_t child) { return (pid_t)must(child, "fork"); }
