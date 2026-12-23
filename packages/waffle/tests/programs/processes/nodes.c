/* Makes a named pipe and a socket, which are files that nobody can run. */
#include "common.h"
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>

int main(void) {
  begin();
  must(mkfifo("pipe", 0777), "mkfifo");
  must(chmod("pipe", 0777), "chmod");
  struct sockaddr_un name = {.sun_family = AF_UNIX, .sun_path = "socket"};
  int fd = (int)must(socket(AF_UNIX, SOCK_STREAM, 0), "socket");
  must(bind(fd, (struct sockaddr *)&name, sizeof name), "bind");
  must(chmod("socket", 0777), "chmod");
  return 0;
}
