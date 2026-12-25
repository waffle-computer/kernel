/* A service: it listens at each path that it is given and says how that went. After "stay" it makes the file READY and never ends. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define READY "/work/ready"

/* Ends the socket only when that did not work. */
static int listen_at(const char *path) {
  struct sockaddr_un name = {.sun_family = AF_UNIX};
  strncpy(name.sun_path, path, sizeof name.sun_path - 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (bind(fd, (struct sockaddr *)&name, sizeof name) == 0 && listen(fd, 1) == 0) return 0;
  int error = errno;
  close(fd);
  errno = error;
  return -1;
}

int main(int count, char **given) {
  int stays = count > 1 && strcmp(given[1], "stay") == 0;
  for (int at = 1 + stays; at < count; at++)
    printf("%s: %s\n", given[at], listen_at(given[at]) ? strerror(errno) : "listens");
  if (fflush(stdout)) return 1;
  if (!stays) return 0;
  int fd = open(READY, O_WRONLY | O_CREAT, 0644);
  if (fd < 0 || close(fd)) return 1;
  for (;;) pause();
}
