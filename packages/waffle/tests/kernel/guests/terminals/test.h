/* What the test programs of this folder share. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int failed;
/* Says what is wrong and goes on, so that one run shows everything. */
#define IS(what, wanted) do { \
  errno = 0; \
  long long found_ = (long long)(what), wanted_ = (long long)(wanted); \
  if (found_ != wanted_) { failed++; printf("BAD %s:%d %s is %lld (%s), not %lld\n", __func__, __LINE__, #what, found_, strerror(errno), wanted_); } \
} while (0)
#define FAILS(what, error) do { \
  errno = 0; \
  long long found_ = (long long)(what); \
  int errno_ = errno; \
  if (found_ != -1 || errno_ != (error)) { failed++; printf("BAD %s:%d %s is %lld (%s), not %s\n", __func__, __LINE__, #what, found_, strerror(errno_), #error); } \
} while (0)

static inline double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static inline void rest(int ms) {
  struct timespec t = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&t, 0);
}
static inline int unblocking(int fd) { return fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); }
static inline int readable(int fd, int ms) {
  struct pollfd one = {fd, POLLIN, 0};
  return poll(&one, 1, ms) == 1 ? one.revents : 0;
}
static inline int finish(const char *name) {
  printf(failed ? "%s: %d wrong\n" : "%s: right\n", name, failed);
  return failed != 0;
}
