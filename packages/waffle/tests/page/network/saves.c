/* saves DIR NAME LAST: somebody else saves numbers in the file DIR/NAME, each larger than the one before. This program is
 * woken when the file changes, and reads what is there. Several saves may come as one. It ends when that is LAST, and says whether
 * an older one ever came back. */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../kernel/guests/terminals/inotify.h"
#include <unistd.h>

/* The number in the file, or 0 while somebody writes it. */
static int saved(const char *path) {
  char text[16] = "";
  int fd = open(path, O_RDONLY);
  if (fd < 0) return 0;
  ssize_t count = read(fd, text, sizeof text - 1);
  close(fd);
  return count > 0 ? atoi(text) : 0;
}
int main(int argc, char **argv) {
  if (argc != 4) return 2;
  char path[256], events[4096];
  int last = atoi(argv[3]), newest = 0, back = 0, fd = inotify_init1(IN_CLOEXEC);
  snprintf(path, sizeof path, "%s/%s", argv[1], argv[2]);
  if (fd < 0 || inotify_add_watch(fd, argv[1], IN_CLOSE_WRITE | IN_MODIFY | IN_MOVED_TO | IN_CREATE) < 0) return 3;
  puts("ready");
  fflush(stdout);
  while (newest < last) {
    if (read(fd, events, sizeof events) <= 0) return 4;
    int now = saved(path);
    if (now && now < newest) back++;
    if (now > newest) newest = now;
  }
  printf("%d, %d came back\n", newest, back);
  return 0;
}
