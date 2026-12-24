/* sync-write HOW TEXT writes to a file in one of four ways, and says how the write, or the fsync after it, came back. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int is(const char *a, const char *b) { return strcmp(a, b) == 0; }

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  const char *how = argv[1];
  int flag = is(how, "O_SYNC") ? O_SYNC : is(how, "O_DSYNC") ? O_DSYNC : 0;
  int fd = open("/tmp/written", O_CREAT | O_WRONLY | O_TRUNC | flag, 0644);
  if (fd < 0) return 1;
  ssize_t length = strlen(argv[2]);
  int error = write(fd, argv[2], length) == length ? 0 : errno;
  if (error == 0 && is(how, "fsync") && fsync(fd) != 0) error = errno;
  if (error == EIO) puts("EIO");
  else puts(error == 0 ? "done" : strerror(error));
  return 0;
}
