/* Reads and writes of no bytes at all. They wait for nothing, but a descriptor that isn't for them still says so. */
#include "common.h"
#include <sys/socket.h>
#include <sys/uio.h>

static const char *moved(ssize_t count) {
  if (count < 0) return error_name(errno);
  return count == 0 ? "0" : "too much";
}
/* `readv` and `writev` once with two empty pieces, and once without any. */
static void look(const char *what, int fd) {
  char byte = 0;
  struct iovec two[2] = {{&byte, 0}, {&byte, 0}};
  printf("%s: read %s", what, moved(read(fd, &byte, 0)));
  printf(" %s", moved(readv(fd, two, 2)));
  printf(" %s", moved(readv(fd, two, 0)));
  printf(", write %s", moved(write(fd, &byte, 0)));
  printf(" %s", moved(writev(fd, two, 2)));
  printf(" %s\n", moved(writev(fd, two, 0)));
}

int main(void) {
  begin();
  int ends[2], pair[2];
  must(pipe(ends), "pipe");
  must(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  look("closed", 99);
  look("negative", -2);
  look("an empty pipe", ends[0]);
  look("its other end", ends[1]);
  look("a socket", pair[0]);
  look("a folder", must(open(".", O_RDONLY | O_DIRECTORY), "a folder"));
  look("only for writing", must(open("file", O_CREAT | O_WRONLY, 0644), "a file"));
  look("only for reading", must(open("file", O_RDONLY), "a file"));
  look("for both", must(open("file", O_RDWR), "a file"));
  return 0;
}
