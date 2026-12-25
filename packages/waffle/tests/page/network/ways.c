/* Connections to another computer, 198.51.100.7, which says one letter and then sends back what it hears.
 *   ways late PATH   ends at once. Its child says so, and connects when somebody has made the file PATH.
 *   ways inherit     ends at once. Its child goes on with a connection that was made before.
 *   ways much BYTES  sends so many while it reads what comes back, and then ends its side first.
 *   ways to PORT ADDRESS...  says for each address what a connection to that port of it comes to. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define CHUNK 20000
#define PATTERN 251
#define REST_US 5000

static int failed(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  return 1;
}
/* A connection after its first letter, or -1. */
static int dial(char *letter) {
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(7000)};
  inet_pton(AF_INET, "198.51.100.7", &to.sin_addr);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0 || connect(fd, (struct sockaddr *)&to, sizeof to)) return -1;
  return read(fd, letter, 1) == 1 ? fd : -1;
}
static int talk(int fd, char letter) {
  char answer[4];
  if (write(fd, "ping", 4) != 4) return failed("write");
  for (size_t got = 0; got < sizeof answer;) {
    ssize_t count = read(fd, answer + got, sizeof answer - got);
    if (count <= 0) return failed("read");
    got += (size_t)count;
  }
  printf("%c %.4s\n", letter, answer);
  return 0;
}

static int late(const char *path) {
  int gate[2];
  if (pipe(gate)) return failed("pipe");
  pid_t child = fork();
  if (child < 0) return failed("fork");
  if (child) return 0;
  char letter, none;
  /* The other end is gone when the parent is. */
  close(gate[1]);
  if (read(gate[0], &none, 1)) return failed("gate");
  puts("alone");
  fflush(stdout);
  while (access(path, F_OK)) usleep(REST_US);
  int fd = dial(&letter);
  return fd < 0 ? failed("connect") : talk(fd, letter);
}
static int inherit(void) {
  char letter, none;
  int fd = dial(&letter), gate[2];
  if (fd < 0) return failed("connect");
  if (pipe(gate)) return failed("pipe");
  pid_t child = fork();
  if (child < 0) return failed("fork");
  if (child) return 0;
  /* The other end is gone when the parent is. */
  close(gate[1]);
  if (read(gate[0], &none, 1)) return failed("gate");
  return talk(fd, letter);
}

static char at(long place) { return (char)(place % PATTERN); }
static int much(long bytes) {
  char letter, chunk[CHUNK];
  long sent = 0, got = 0;
  int fd = dial(&letter), wrong = 0;
  if (fd < 0) return failed("connect");
  if (fcntl(fd, F_SETFL, O_NONBLOCK)) return failed("fcntl");
  for (;;) {
    struct pollfd one = {.fd = fd, .events = sent < bytes ? POLLIN | POLLOUT : POLLIN};
    if (poll(&one, 1, -1) < 0) return failed("poll");
    if (one.revents & POLLOUT) {
      size_t size = bytes - sent < CHUNK ? (size_t)(bytes - sent) : CHUNK;
      for (size_t i = 0; i < size; i++) chunk[i] = at(sent + (long)i);
      ssize_t count = write(fd, chunk, size);
      if (count < 0 && errno != EAGAIN) return failed("write");
      if (count > 0) sent += count;
      if (count > 0 && sent == bytes && shutdown(fd, SHUT_WR)) return failed("shutdown");
    }
    if (!(one.revents & (POLLIN | POLLHUP))) continue;
    ssize_t count = read(fd, chunk, sizeof chunk);
    if (count < 0 && errno != EAGAIN) return failed("read");
    if (!count) break;
    for (ssize_t i = 0; i < count; i++) wrong |= chunk[i] != at(got + i);
    if (count > 0) got += count;
  }
  printf("%c %ld back, %s\n", letter, got, wrong ? "wrong" : "right");
  return 0;
}

static void to(int port, const char *address) {
  struct sockaddr_in v4 = {.sin_family = AF_INET, .sin_port = htons(port)};
  struct sockaddr_in6 v6 = {.sin6_family = AF_INET6, .sin6_port = htons(port)};
  int is4 = inet_pton(AF_INET, address, &v4.sin_addr) == 1;
  if (!is4 && inet_pton(AF_INET6, address, &v6.sin6_addr) != 1) {
    printf("%s: no address\n", address);
    return;
  }
  int fd = socket(is4 ? AF_INET : AF_INET6, SOCK_STREAM, 0);
  int failed = connect(fd, is4 ? (struct sockaddr *)&v4 : (struct sockaddr *)&v6, is4 ? sizeof v4 : sizeof v6);
  printf("%s: %s\n", address, failed ? strerror(errno) : "connected");
  close(fd);
}

int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "late")) return late(argv[2]);
  if (argc == 2 && !strcmp(argv[1], "inherit")) return inherit();
  if (argc == 3 && !strcmp(argv[1], "much")) return much(atol(argv[2]));
  if (argc > 3 && !strcmp(argv[1], "to")) {
    for (int i = 3; i < argc; i++) to(atoi(argv[2]), argv[i]);
    return 0;
  }
  return 2;
}
