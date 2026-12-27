/* A program that is killed while it waits leaves nothing behind: no name, no lock, no other end, no reader. */
#include "other-half.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include "../../kernel/guests/terminals/inotify.h"
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>

/* Where the other half finds its end of a connection, and where it says that it is about to wait. A shell can only name the last one. */
#define ITS_END 10
#define READY 9
#define HELD "held"
#define WANTED "wanted"
#define FIFO "fifo"
#define NAME "socket"

static int listener(void) {
  struct sockaddr_un name = {.sun_family = AF_UNIX, .sun_path = NAME};
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (bind(fd, (struct sockaddr *)&name, sizeof name) || listen(fd, 1)) return -1;
  return fd;
}
static int port_of(int fd) {
  struct sockaddr_in name = {0};
  socklen_t length = sizeof name;
  getsockname(fd, (struct sockaddr *)&name, &length);
  return ntohs(name.sin_port);
}
static int bound(int port) {
  struct sockaddr_in name = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (bind(fd, (struct sockaddr *)&name, sizeof name) || listen(fd, 1)) return -1;
  return fd;
}
static void ready(int number) { write(READY, &number, sizeof number); }

/* The other half. It never comes back from any of these. */
static long wait_for(const char *what) {
  struct epoll_event event = {.events = EPOLLIN};
  uint64_t value;
  if (!strcmp(what, "accept")) {
    int fd = bound(0);
    ready(port_of(fd));
    return accept(fd, NULL, NULL);
  }
  if (!strcmp(what, "accept-by-path")) {
    int fd = listener();
    ready(0);
    return accept(fd, NULL, NULL);
  }
  if (!strcmp(what, "lock")) {
    flock(open(HELD, O_RDWR | O_CREAT, 0600), LOCK_EX);
    ready(0);
    return flock(open(WANTED, O_RDWR), LOCK_EX);
  }
  if (!strcmp(what, "range")) {
    struct flock range = {.l_type = F_WRLCK, .l_len = 5};
    fcntl(open(HELD, O_RDWR | O_CREAT, 0600), F_SETLK, &range);
    ready(0);
    return fcntl(open(WANTED, O_RDWR), F_SETLKW, &range);
  }
  int watch = inotify_init1(0), events = eventfd(0, 0), epoll = epoll_create1(0);
  epoll_ctl(epoll, EPOLL_CTL_ADD, ITS_END, &event);
  ready(0);
  if (!strcmp(what, "recv")) return recv(ITS_END, copy, sizeof copy, MSG_WAITALL);
  if (!strcmp(what, "send")) return send(ITS_END, large, sizeof large, 0) + send(ITS_END, large, sizeof large, 0) + send(ITS_END, large, sizeof large, 0);
  if (!strcmp(what, "open")) return open(FIFO, O_RDONLY);
  if (!strcmp(what, "epoll")) return epoll_wait(epoll, &event, 1, -1);
  if (!strcmp(what, "eventfd")) return read(events, &value, sizeof value);
  inotify_add_watch(watch, "/tmp", IN_DELETE_SELF);
  return read(watch, copy, sizeof copy);
}
/* Starts it, and kills it when it waits. Answers what it said. What it sends has to come to `end` before. */
static int killed_after(const char *what, int end) {
  int number = -1, line[2];
  printf("- %s\n", what);
  if (pipe(line) || dup2(line[1], READY) < 0) exit(1);
  pid_t other = start("wait", what);
  close(READY);
  close(line[1]);
  read(line[0], &number, sizeof number);
  close(line[0]);
  if (end >= 0) recv(end, copy, 1, MSG_PEEK);
  rest(A_WHILE);
  kill(other, SIGKILL);
  close(ITS_END);
  ended(other);
  return number;
}
static int killed(const char *what) { return killed_after(what, -1); }
/* The same with a connection between the two. */
static int connected(const char *what) {
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) || dup2(pair[1], ITS_END) < 0) exit(1);
  close(pair[1]);
  fcntl(pair[0], F_SETFD, FD_CLOEXEC);
  killed_after(what, strcmp(what, "send") ? -1 : pair[0]);
  return pair[0];
}
static void drain(int fd) {
  long bytes, some = 0;
  while ((bytes = recv(fd, copy, sizeof copy, 0)) > 0) some = 1;
  printf("some came: %ld\n", some);
  say("then the end", bytes);
  close(fd);
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3) return wait_for(arguments[2]) != 0;
  enter_folder();

  int port = killed("accept");
  int fd = bound(port);
  printf("the port is free: %d\n", port > 0 && fd >= 0);
  close(fd);
  killed("accept-by-path");
  say("the name is still there", listener());
  unlink(NAME);
  fd = listener();
  printf("and free: %d\n", fd >= 0);
  close(fd);

  drain(connected("recv"));
  drain(connected("send"));
  close(connected("epoll"));
  close(connected("eventfd"));
  close(connected("inotify"));

  int held = open(HELD, O_RDWR | O_CREAT | O_CLOEXEC, 0600), wanted = open(WANTED, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  flock(wanted, LOCK_EX);
  killed("lock");
  say("what it held", flock(held, LOCK_EX | LOCK_NB));
  flock(wanted, LOCK_UN);
  say("what it wanted", flock(wanted, LOCK_EX | LOCK_NB));
  struct flock range = {.l_type = F_WRLCK, .l_len = 5};
  fcntl(wanted, F_SETLK, &range);
  killed("range");
  say("what it held", fcntl(held, F_SETLK, &range));
  range.l_type = F_UNLCK;
  fcntl(wanted, F_SETLK, &range);
  range.l_type = F_WRLCK;
  say("what it wanted", fcntl(wanted, F_SETLK, &range));

  mkfifo(FIFO, 0600);
  killed("open");
  say("nobody reads", open(FIFO, O_WRONLY | O_NONBLOCK));
  unlink(NAME), unlink(HELD), unlink(WANTED), unlink(FIFO);
  leave_folder();
  return 0;
}
