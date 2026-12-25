/* Reads of nothing: `read`, and `readv` once with two empty pieces and once without any. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/uio.h>
#include <unistd.h>

static const char *said(ssize_t count) {
  if (count >= 0) return count == 0 ? "0" : "too much";
  if (errno == EISDIR) return "EISDIR";
  return errno == EBADF ? "EBADF" : strerror(errno);
}
static void look(const char *what, int fd) {
  char byte = 0;
  struct iovec two[2] = {{&byte, 0}, {&byte, 0}};
  printf("%s: %s", what, said(read(fd, &byte, 0)));
  printf(" %s", said(readv(fd, two, 2)));
  printf(" %s\n", said(readv(fd, two, 0)));
}
int main(void) {
  look("a folder", open(".", O_RDONLY | O_DIRECTORY));
  look("closed", 99);
  return 0;
}
