/* Makes what the kernel's shell has no commands for: links, modes, a named pipe, a socket, and files with any bytes. */
#include "common.h"
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>

static void link_to(char **args) { must(symlink(args[0], args[1]), args[1]); }
static void mode(char **args) { must(chmod(args[1], (mode_t)strtol(args[0], NULL, 8)), args[1]); }
static void pipe_named(char **args) {
  must(mkfifo(args[0], 0777), "mkfifo");
  must(chmod(args[0], 0777), "chmod");
}
static void socket_named(char **args) {
  struct sockaddr_un name = {.sun_family = AF_UNIX};
  snprintf(name.sun_path, sizeof name.sun_path, "%s", args[0]);
  int fd = (int)must(socket(AF_UNIX, SOCK_STREAM, 0), "socket");
  must(bind(fd, (struct sockaddr *)&name, sizeof name), "bind");
  must(chmod(args[0], 0777), "chmod");
}
static int digit(char letter) {
  static const char all[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const char *found = strchr(all, letter);
  return found ? (int)(found - all) : 0;
}
/* A program from its base64. */
static void program(char **args) {
  int fd = (int)must(open(args[0], O_WRONLY | O_CREAT | O_TRUNC, 0755), args[0]);
  unsigned bits = 0, held = 0;
  for (const char *at = args[1]; *at && *at != '='; at++) {
    bits = bits << 6 | (unsigned)digit(*at);
    held += 6;
    if (held < 8) continue;
    held -= 8;
    tell(fd, (char)(bits >> held));
  }
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"link", link_to}, {"mode", mode}, {"pipe", pipe_named}, {"socket", socket_named},
                                     {"program", program}, {0}},
              args);
}
