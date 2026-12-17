#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

int main(void) {
  int fd = STDOUT_FILENO;
  assert(getpid() == 42);
  assert(fcntl(fd, F_GETFD) == FD_CLOEXEC);
  assert(fcntl(fd, F_SETFD, 0) == 0);
  assert(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0);
  assert(fcntl(fd, F_DUPFD, 0) == -1 && errno == EINVAL);
  assert(fcntl(fd, F_DUPFD_CLOEXEC, 0) == -1 && errno == EINVAL);
  assert(dup(fd) == -1 && errno == ENOTSUP);
  assert(dup2(fd, fd) == fd);
  assert(dup2(fd, 10) == -1 && errno == ENOTSUP);
  int ends[2];
  assert(pipe(ends) == -1 && errno == ENOTSUP);
  struct rlimit limit;
  assert(getrlimit(RLIMIT_NOFILE, &limit) == -1 && errno == ENOSYS);
  struct pollfd output = {.fd = fd, .events = POLLOUT};
  sigset_t blocked;
  assert(sigfillset(&blocked) == 0);
  assert(ppoll(&output, 1, NULL, &blocked) == -1 && errno == ENOSYS);
  const struct timespec interval = {.tv_nsec = 1000000};
  assert(nanosleep(&interval, NULL) == 0);
  struct timespec deadline;
  assert(clock_gettime(CLOCK_MONOTONIC, &deadline) == 0);
  assert(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &deadline, NULL) == 0);
  assert(usleep(1000) == 0);
  assert(sleep(1) == 0);
}
