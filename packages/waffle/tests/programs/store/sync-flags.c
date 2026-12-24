/* Files whose writes are on the disk when they return. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void try(const char *name, int flag) {
  int fd = open("file", O_CREAT | O_RDWR | O_TRUNC | flag, 0644);
  if (fd < 0) {
    printf("%s: open says %s\n", name, strerror(errno));
    return;
  }
  char text[8] = "";
  ssize_t wrote = write(fd, "saved", 5);
  ssize_t more = pwrite(fd, "S", 1, 0);
  ssize_t count = pread(fd, text, sizeof text - 1, 0);
  int is_kept = (fcntl(fd, F_GETFL) & flag) == flag;
  printf("%s: wrote %zd and %zd, read %zd %s, the flag is kept %d\n", name, wrote, more, count,
         text, is_kept);
  close(fd);
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "data") == 0) try("O_DSYNC", O_DSYNC);
  else try("O_SYNC", O_SYNC);
  return 0;
}
