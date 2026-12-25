/* Datagrams to another computer, 198.51.100.7, beside those of `libc-udp-egress.c`.
 *   outside-datagrams inherit  a child sends with the socket of its parent
 *   outside-datagrams full     sends until there is no room, and again when there is
 *   outside-datagrams burst    gets more at once than a socket holds */
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#define ECHO 7000
#define CONTROL 7001
#define BURST 1000
#define BYTES 1000
/* More than any system lets wait. */
#define MOST 1000000

static void check(int isRight, const char *what) {
  if (isRight) return;
  printf("%s: %s\n", what, strerror(errno));
  exit(1);
}
static int peer(int flags, int port) {
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(port)};
  inet_pton(AF_INET, "198.51.100.7", &to.sin_addr);
  int fd = socket(AF_INET, SOCK_DGRAM | flags, 0);
  check(fd >= 0, "socket");
  check(!connect(fd, (struct sockaddr *)&to, sizeof to), "connect");
  return fd;
}
static void ask(int fd, const char *text, const char *wanted) {
  char answer[64];
  check(send(fd, text, strlen(text), 0) == (ssize_t)strlen(text), "send");
  ssize_t count = recv(fd, answer, sizeof answer, 0);
  check(count == (ssize_t)strlen(wanted) && !memcmp(answer, wanted, (size_t)count), "recv");
}

static int inherit(void) {
  int fd = peer(0, ECHO), status;
  ask(fd, "parent", "parent");
  pid_t child = fork();
  check(child >= 0, "fork");
  if (!child) {
    ask(fd, "child", "child");
    _exit(0);
  }
  check(waitpid(child, &status, 0) == child && !status, "child");
  ask(fd, "again", "again");
  puts("inherit: right");
  return 0;
}
static int full(void) {
  int fd = peer(SOCK_NONBLOCK, ECHO), count = 0;
  char text[16];
  for (;; count++) {
    check(count < MOST, "never full");
    int length = snprintf(text, sizeof text, "%d", count);
    if (send(fd, text, (size_t)length, 0) == length) continue;
    check(errno == EAGAIN, "send");
    break;
  }
  struct pollfd one = {.fd = fd, .events = POLLOUT};
  check(poll(&one, 1, 0) == 0, "room without room");
  printf("full after %d\n", count);
  fflush(stdout);
  check(poll(&one, 1, -1) == 1 && one.revents & POLLOUT, "room");
  check(send(fd, "last", 4, 0) == 4, "send again");
  return 0;
}
static int burst(void) {
  static char bytes[BYTES + 1];
  int fd = peer(0, ECHO), kept = 0;
  check(send(fd, "burst", 5, 0) == 5, "send");
  ask(peer(0, CONTROL), "ready?", "ready");
  for (ssize_t count; (count = recv(fd, bytes, sizeof bytes, MSG_DONTWAIT)) >= 0; kept++)
    check(count == BYTES && bytes[0] == 'b' && bytes[BYTES - 1] == 'b', "a part of one");
  check(errno == EAGAIN, "recv");
  printf("burst: %s, and each is whole\n", kept > 0 && kept < BURST ? "some are lost" : "wrong");
  return 0;
}
int main(int argc, char **argv) {
  const char *what = argc == 2 ? argv[1] : "";
  if (!strcmp(what, "inherit")) return inherit();
  if (!strcmp(what, "full")) return full();
  if (!strcmp(what, "burst")) return burst();
  return 2;
}
