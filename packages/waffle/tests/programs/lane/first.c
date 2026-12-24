/*
 * Opens a name that is not in memory, so that `open` has to wait for it. That needs a page which was loaded anew, see
 * `tests/kernel/lane/first-open.ts`. On Linux and in the other suites it is a FIFO like any other.
 */
#include "other-half.h"
#include <sys/stat.h>

/* It gives up after a while, so that a reader which has gone on too early can still say so. */
static int write_end(const char *path) {
  int fd = -1;
  for (int tries = 0; fd < 0 && tries < 50; tries++) {
    rest(100);
    fd = open(path, O_WRONLY | O_NONBLOCK);
  }
  return fd < 0 || write(fd, "through", 7) != 7;
}
/* What `open` has kept for itself while it waited must not count for the next call. */
static int read_end(const char *path) {
  char word[8] = "";
  pid_t other = start("write", path);
  int fd = open(path, O_RDONLY), error = errno;
  ssize_t wrote = write(1, "0123456789\n", 11);
  errno = error;
  if (fd < 0) say("open", fd);
  else printf("open: %d\n", fd > 2);
  say("write", wrote);
  say("read", read(fd, word, sizeof word));
  printf("%s\n", word);
  ended(other);
  return 0;
}
int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count != 3) return 2;
  const char *role = arguments[1], *word = arguments[2];
  if (!strcmp(role, "make")) return mkfifo(word, 0600) != 0;
  if (!strcmp(role, "write")) return write_end(word);
  return read_end(word);
}
