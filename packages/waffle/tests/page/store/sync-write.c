/* Writes to a file in one of four ways, and says with which error number the write, or the fsync after it, came back. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int is(const char *a, const char *b) { return strcmp(a, b) == 0; }

int main(int argc, char **argv) {
  const char *how = argc > 1 ? argv[1] : "plain";
  int flag = is(how, "O_SYNC") ? O_SYNC : is(how, "O_DSYNC") ? O_DSYNC : 0;
  int fd = open("/tmp/written", O_CREAT | O_WRONLY | O_TRUNC | flag, 0644);
  if (fd < 0) return 1;
  int error = write(fd, "saved", 5) == 5 ? 0 : errno;
  if (error == 0 && is(how, "fsync") && fsync(fd) != 0) error = errno;
  printf("%d\n", error);
  return 0;
}
