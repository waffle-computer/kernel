/* What is left of a connection whose other end went without reading all, or was never taken. */
#include "common.h"
#include <signal.h>
#include <sys/resource.h>

static unsigned char bytes[4 * KIB * KIB];

static struct address place(const char *kind) { return is_tcp(kind) ? here(0) : nowhere("reset", 5); }
/* Reading, reading again and writing, as a program would find out. */
static void finds_out(const char *kind, int fd) {
  char some[8];
  waits_for(fd, POLLIN, PATIENCE_MS);
  printf("%s: %s, ", kind, state_of(fd));
  printf("read %s, ", answer(recv(fd, some, sizeof some, 0)));
  printf("%s, ", answer(recv(fd, some, sizeof some, 0)));
  printf("write %s\n", answer(send(fd, "x", 1, 0)));
}
static void never_taken(const char *kind) {
  int server = listening(place(kind), 4);
  int client = must(connected(name_of(server)), "connect");
  close(server);
  finds_out(kind, client);
}

static struct rlimit usual;
/* No descriptor is free until `again`. */
static void full(void) {
  int next = must(dup(STDOUT_FILENO), "dup");
  close(next);
  getrlimit(RLIMIT_NOFILE, &usual);
  struct rlimit less = {next, usual.rlim_max};
  must(setrlimit(RLIMIT_NOFILE, &less), "setrlimit");
}
static void again(void) { must(setrlimit(RLIMIT_NOFILE, &usual), "setrlimit"); }

/* A connection stays with the listener when the program has no descriptor for it. */
static void no_room(const char *kind) {
  int server = listening(place(kind), 4);
  int first = must(connected(name_of(server)), "connect"), second = must(connected(name_of(server)), "connect");
  tell(first, '1');
  full();
  printf("%s: no descriptor: %s, ", kind, answer(accept(server, NULL, NULL)));
  printf("%s, it still waits: %s, ", answer(accept(server, NULL, NULL)), state_of(server));
  again();
  int taken = must(accept(server, NULL, NULL), "accept");
  printf("then it is taken, and the first one: %c, ", hear(taken));
  full();
  printf("again none: %s\n", answer(accept(server, NULL, NULL)));
  close(server);
  again();
  finds_out("the other one, when the listener closes", second);
}
/* The peer goes in the middle of a send that waits. */
static void midway(const char *kind) {
  int ends[2];
  connection(kind, ends);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(ends[0]);
    recv(ends[1], bytes, 64 * KIB, MSG_WAITALL);
    rest(AT_REST_MS);
    _exit(0);
  }
  close(ends[1]);
  ssize_t sent = send(ends[0], bytes, sizeof bytes, 0);
  printf("%s: a part went: %d, ", kind, sent >= 64 * KIB && sent < (ssize_t)sizeof bytes);
  printf("then %s, ", answer(send(ends[0], bytes, 1, 0)));
  printf("%s, ", answer(send(ends[0], bytes, 1, 0)));
  puts(end_of(child));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1], *kind = args[2];
  if (strcmp(scene, "never-taken") == 0) never_taken(kind);
  if (strcmp(scene, "no-room") == 0) no_room(kind);
  if (strcmp(scene, "midway") == 0) midway(kind);
  return 0;
}
