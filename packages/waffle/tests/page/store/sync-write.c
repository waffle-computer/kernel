/* sync-write HOW TEXT writes to a file in one of these ways, and says how the write, or the fsync after it, came back. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int is(const char *a, const char *b) { return strcmp(a, b) == 0; }

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  const char *how = argv[1];
  int flag = strncmp(how, "O_SYNC", 6) == 0 ? O_SYNC : is(how, "O_DSYNC") ? O_DSYNC : 0;
  int makes = is(how, "only fsync") ? 0 : O_CREAT | O_TRUNC;
  int fd = open("/work/written", O_WRONLY | makes | flag, 0644);
  if (fd < 0) return 1;
  if (is(how, "O_SYNC after F_SETFL") && fcntl(fd, F_SETFL, O_APPEND) != 0) return 1;
  ssize_t length = strlen(argv[2]);
  ssize_t count = is(how, "O_SYNC and pwrite") ? pwrite(fd, argv[2], length, 0) : write(fd, argv[2], length);
  int error = count == length ? 0 : errno;
  if (error == 0 && strstr(how, "fsync") && fsync(fd) != 0) error = errno;
  if (error == EIO) puts("EIO");
  else puts(error == 0 ? "done" : strerror(error));
  return 0;
}
