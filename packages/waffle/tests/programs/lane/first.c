/*
 * Opens names that are not in memory, so that `open` has to wait for them. That needs a page which was loaded anew, see
 * `tests/kernel/lane/first-open.ts`. On Linux and in the other suites the FIFO is like any other.
 */
#include "other-half.h"
#include <sys/stat.h>

/* The other half never comes before this time is over. */
#define COMES_AFTER 100
/* It gives up after a while, so that a reader which has gone on too early can still say so. */
static int write_end(const char *path) {
  int fd = -1;
  for (int tries = 0; fd < 0 && tries < 50; tries++) {
    rest(COMES_AFTER);
    fd = open(path, O_WRONLY | O_NONBLOCK);
  }
  return fd < 0 || write(fd, "through", 7) != 7;
}
static double now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1e3 + now.tv_nsec / 1e6;
}
/*
 * What `open` has kept for itself while it waited must not count for the next call. Nor may that one wait in its place,
 * which only the time tells: a program behind a lane reads the clock without a call. A clock may be a little coarse.
 */
static int read_end(const char *path) {
  char word[8] = "";
  double before = now_ms();
  pid_t other = start("write", path);
  int fd = open(path, O_RDONLY), error = errno;
  int waited = now_ms() - before >= COMES_AFTER - 5;
  ssize_t wrote = write(1, "0123456789\n", 11);
  errno = error;
  if (fd < 0) say("open", fd);
  else printf("open: %d\n", fd > 2);
  printf("it waited: %d\n", waited);
  say("write", wrote);
  say("read", read(fd, word, sizeof word));
  printf("%s\n", word);
  ended(other);
  return 0;
}
/* Enough that at least one of them comes during a wait, and not between two. */
#define SIGNALS 10
/* The page is asked for this name each time, and doesn't have it. */
static void with_signals(const char *what, const char *path, int signal, int flags) {
  handled = 0;
  handle(signal, count, flags);
  pid_t sender = keep_signalling(signal);
  int error = ENOENT;
  while (error == ENOENT && handled < SIGNALS) error = open(path, O_RDONLY) < 0 ? errno : 0;
  quiet(sender);
  printf("%s: %s\n", what, name_of(error));
}
static int interrupted(const char *path) {
  with_signals("SIGINT without SA_RESTART", path, SIGINT, 0);
  with_signals("SIGINT with SA_RESTART", path, SIGINT, SA_RESTART);
  with_signals("SIGUSR1 without SA_RESTART", path, SIGUSR1, 0);
  return 0;
}
int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count != 3) return 2;
  const char *role = arguments[1], *word = arguments[2];
  if (!strcmp(role, "make")) return mkfifo(word, 0600) != 0;
  if (!strcmp(role, "write")) return write_end(word);
  if (!strcmp(role, "read")) return read_end(word);
  if (!strcmp(role, "interrupted")) return interrupted(word);
  return send_signal(role, word);
}
