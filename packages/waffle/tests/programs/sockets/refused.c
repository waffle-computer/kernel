/* The other side answers and takes nothing more: it closes the connection while bytes are there that it hasn't read, as a web server
 * does that refuses an upload. The program hears the answer, and only then that the connection was reset.
 *   refused SCENE           the other side is a child of this program
 *   refused SCENE ADDRESS   it is at this address. It does what its first byte says, see `other`. */
#include "common.h"
#include <signal.h>

enum { PORT = 7000, ANSWER = 20000, REQUEST = 1000 };
/* What the other side does: it answers at once, or it ends its answer before the reset, or it answers only behind the program's end. */
enum { RESETS = 'r', ENDS_FIRST = 'e', HEARS_END = 'h' };

static int pipe_signals;
static void count(int signal) {
  (void)signal;
  pipe_signals++;
}

static void other(int server) {
  static unsigned char reply[ANSWER], rest[REQUEST];
  /* As if it still had something to read, also when it has read everything. */
  struct linger now = {1, 0};
  int fd = must(accept(server, NULL, NULL), "accept");
  char how = hear(fd);
  while (how == HEARS_END && recv(fd, rest, sizeof rest, 0) > 0) continue;
  fill(reply, 0, sizeof reply);
  send_all(fd, reply, sizeof reply);
  if (how == ENDS_FIRST) must(shutdown(fd, SHUT_WR), "shutdown");
  if (how == HEARS_END) must(setsockopt(fd, SOL_SOCKET, SO_LINGER, &now, sizeof now), "setsockopt");
  /* Otherwise the rest of the request is unread. */
  close(fd);
  _exit(0);
}
/* A connection that has sent a request. */
static int asks(const char *address, char how) {
  char request[REQUEST] = {how};
  struct address to = here(PORT);
  if (address) {
    if (inet_pton(AF_INET, address, &to.four.sin_addr) != 1) give_up("address");
  } else {
    int server = listening(here(0), 1);
    to = name_of(server);
    if (must(fork(), "fork") == 0) other(server);
    close(server);
  }
  int fd = must(connected(to), "connect");
  send_all(fd, request, sizeof request);
  return fd;
}
/* The other side is gone. Nobody has told the program yet. */
static void is_over(int fd) {
  if (!waits_for(fd, 0, PATIENCE_MS)) give_up("nothing happened");
}

static const char *pending(int fd) {
  int error = 0;
  socklen_t length = sizeof error;
  must(getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length), "getsockopt");
  return error ? error_name(error) : "none";
}
/* How the last `drain` has ended. */
static const char *end(void) { return errno ? error_name(errno) : "the end"; }
static void reads(int fd) {
  size_t got = drain(fd, 0);
  printf("read %zu, then %s, ", got, end());
  size_t more = drain(fd, got);
  printf("then %s\n", more ? "more" : end());
}
static void writes(int fd) {
  for (int times = 0; times < 2; times++) {
    pipe_signals = 0;
    printf("write %s", answer(write(fd, "x", 1)));
    printf("%s%s", pipe_signals ? " and SIGPIPE" : "", times ? "\n" : ", ");
  }
}
/* Asking for the error takes it away. */
static void looks(int fd) {
  for (int times = 0; times < 2; times++) {
    printf("poll %s, ", state_of(fd));
    printf("SO_ERROR %s%s", pending(fd), times ? "\n" : ", ");
  }
}

static int is(const char *scene, const char *name) { return strcmp(scene, name) == 0; }
static char wanted_by(const char *scene) {
  if (is(scene, "after-its-end")) return ENDS_FIRST;
  return is(scene, "ends") ? HEARS_END : RESETS;
}

int main(int arguments, char **args) {
  static unsigned char piece[64 * KIB];
  begin();
  signal(SIGPIPE, count);
  const char *scene = args[1];
  int fd = asks(arguments > 2 ? args[2] : NULL, wanted_by(scene));
  if (is(scene, "waits")) {
    printf("poll wakes: %d\n", waits_for(fd, POLLIN, PATIENCE_MS) != 0);
    reads(fd);
    looks(fd);
    writes(fd);
  }
  if (is(scene, "sends")) {
    while (write(fd, piece, sizeof piece) > 0) continue;
    printf("no more goes: %s%s\n", error_name(errno), pipe_signals ? " and SIGPIPE" : "");
    writes(fd);
    reads(fd);
  }
  if (is(scene, "ends")) {
    must(shutdown(fd, SHUT_WR), "shutdown");
    is_over(fd);
    reads(fd);
    writes(fd);
  }
  if (is(scene, "reads") || is(scene, "after-its-end")) {
    is_over(fd);
    reads(fd);
    writes(fd);
    looks(fd);
  }
  if (is(scene, "writes")) {
    is_over(fd);
    writes(fd);
    looks(fd);
    reads(fd);
  }
  if (is(scene, "looks")) {
    is_over(fd);
    looks(fd);
    reads(fd);
    writes(fd);
  }
  return 0;
}
