/* Talks to a service on a Unix socket.
 *   dials ask PATH TEXT          sends the text and prints the answer
 *   dials many PATH COUNT BYTES  sends on all connections at once, reads what comes back, and counts those that are right */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define MOST 256
#define CHUNK 20000
#define PATTERN 251

static int failed(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  return 1;
}
static int dial(const char *path) {
  struct sockaddr_un to = {.sun_family = AF_UNIX};
  strncpy(to.sun_path, path, sizeof to.sun_path - 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  return connect(fd, (struct sockaddr *)&to, sizeof to) ? -1 : fd;
}

static int ask(const char *path, const char *text) {
  char answer[4096];
  int fd = dial(path);
  if (fd < 0) return failed("connect");
  size_t length = strlen(text);
  if (write(fd, text, length) != (ssize_t)length) return failed("write");
  if (shutdown(fd, SHUT_WR)) return failed("shutdown");
  ssize_t count;
  while ((count = read(fd, answer, sizeof answer)) > 0) fwrite(answer, 1, (size_t)count, stdout);
  return count < 0 ? failed("read") : 0;
}

struct stream {
  long sent, got;
  int is_wrong;
};
static unsigned char at(int number, long place) { return (unsigned char)((number + place) % PATTERN); }

static int send_some(int fd, int number, struct stream *one, long bytes) {
  unsigned char chunk[CHUNK];
  long left = bytes - one->sent;
  size_t size = left < CHUNK ? (size_t)left : CHUNK;
  for (size_t i = 0; i < size; i++) chunk[i] = at(number, one->sent + (long)i);
  ssize_t count = write(fd, chunk, size);
  if (count < 0) return errno == EAGAIN ? 0 : -1;
  one->sent += count;
  return one->sent == bytes ? shutdown(fd, SHUT_WR) : 0;
}
/* 1 at the end. */
static int read_some(int fd, int number, struct stream *one) {
  unsigned char chunk[CHUNK];
  ssize_t count = read(fd, chunk, sizeof chunk);
  if (count < 0) return errno == EAGAIN ? 0 : -1;
  for (ssize_t i = 0; i < count; i++) one->is_wrong |= chunk[i] != at(number, one->got + (long)i);
  one->got += count;
  return count == 0;
}
static int many(const char *path, int count, long bytes) {
  static struct pollfd all[MOST];
  static struct stream streams[MOST];
  for (int i = 0; i < count; i++) {
    all[i] = (struct pollfd){.fd = dial(path), .events = POLLIN | POLLOUT};
    if (all[i].fd < 0) return failed("connect");
    if (fcntl(all[i].fd, F_SETFL, O_NONBLOCK)) return failed("fcntl");
  }
  int right = 0;
  for (int open = count; open > 0;) {
    if (poll(all, (nfds_t)count, -1) < 0) return failed("poll");
    for (int i = 0; i < count; i++) {
      struct stream *one = &streams[i];
      if (all[i].revents & POLLOUT && one->sent < bytes && send_some(all[i].fd, i, one, bytes)) return failed("write");
      if (one->sent == bytes) all[i].events = POLLIN;
      if (!(all[i].revents & (POLLIN | POLLHUP))) continue;
      int end = read_some(all[i].fd, i, one);
      if (end < 0) return failed("read");
      if (!end) continue;
      right += one->got == bytes && !one->is_wrong;
      close(all[i].fd);
      all[i].fd = -1;
      open--;
    }
  }
  printf("%d of %d\n", right, count);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && !strcmp(argv[1], "ask")) return ask(argv[2], argv[3]);
  if (argc == 5 && !strcmp(argv[1], "many") && atoi(argv[3]) <= MOST) return many(argv[2], atoi(argv[3]), atol(argv[4]));
  return 2;
}
