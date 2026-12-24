/* A listener as a descriptor: what `poll` says, what goes on to the connections, copies of it, and its end. */
#include "common.h"
#include <signal.h>

static int waits(int fd) { return (fcntl(fd, F_GETFL) & O_NONBLOCK) == 0; }
static int is_marked(int fd) { return (fcntl(fd, F_GETFD) & FD_CLOEXEC) != 0; }

static void ready(void) {
  int server = listening(here(0), 4);
  must(fcntl(server, F_SETFL, O_NONBLOCK), "fcntl");
  printf("nobody: %s, %s\n", answer(accept(server, NULL, NULL)), state_of(server));
  int client = must(connected(name_of(server)), "connect");
  waits_for(server, POLLIN, PATIENCE_MS);
  printf("one comes: %s, ", state_of(server));
  printf("still %s, ", state_of(server));
  int taken = must(accept(server, NULL, NULL), "accept");
  /* The listener's own flags stay with it. */
  printf("it is taken, and waits: %d, marked: %d, then %s, ", waits(taken), is_marked(taken), state_of(server));
  printf("%s\n", answer(accept(server, NULL, NULL)));
  int second = must(connected(name_of(server)), "connect");
  waits_for(server, POLLIN, PATIENCE_MS);
  int quick = must(accept4(server, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC), "accept4");
  char what;
  printf("asked for: waits %d, marked %d, read: %s\n", waits(quick), is_marked(quick), answer(read(quick, &what, 1)));
  must(fcntl(server, F_SETFL, 0), "fcntl");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    rest(AT_REST_MS);
    must(connected(name_of(server)), "connect");
    rest(AT_REST_MS);
    tell(must(connected(name_of(server)), "connect"), 'x');
    _exit(0);
  }
  int events = waits_for(server, POLLIN, PATIENCE_MS);
  close(must(accept(server, NULL, NULL), "accept"));
  printf("a poll wakes: %d, ", events == POLLIN);
  printf("an accept wakes: %c, %s\n", hear(must(accept(server, NULL, NULL), "accept")), end_of(child));
  close(client);
  close(second);
}
/* What is wrong takes no connection away. */
static void wrong(void) {
  int server = listening(here(0), 4);
  int client = must(connected(name_of(server)), "connect");
  waits_for(server, POLLIN, PATIENCE_MS);
  const int flags[] = {1, 2, 8, 16, 0x10000, -1};
  int refused = 0;
  for (size_t at = 0; at < sizeof flags / sizeof *flags; at++)
    refused += accept4(server, NULL, NULL, flags[at]) == -1 && errno == EINVAL;
  printf("wrong flags: %d of 6 refused, ", refused);
  int taken = must(accept(server, NULL, NULL), "accept"), pipe_ends[2];
  tell(client, 'x');
  printf("the connection is there: %c\n", hear(taken));
  must(pipe(pipe_ends), "pipe");
  int closed = must(dup(server), "dup");
  close(closed);
  printf("accept on a pipe: %s, ", answer(accept(pipe_ends[0], NULL, NULL)));
  printf("on none: %s, ", answer(accept(closed, NULL, NULL)));
  printf("on a connection: %s, ", answer(accept(taken, NULL, NULL)));
  printf("on one that doesn't listen: %s\n", answer(accept(socket_of(AF_INET, SOCK_STREAM), NULL, NULL)));
}
/* The reasons that calls on the wrong kind of socket give. */
static void reasons(void) {
  int server = listening(here(0), 1), client = must(connected(name_of(server)), "connect");
  char what;
  printf("the listener itself: receive %s, ", answer(recv(server, &what, 1, 0)));
  printf("send %s, ", answer(send(server, "x", 1, 0)));
  printf("connect %s\n", answer(connect_to(server, here(1))));
  int local = listening(nowhere("wrong", 5), 1), lone = socket_of(AF_UNIX, SOCK_STREAM);
  printf("a local one: receive %s, ", answer(recv(local, &what, 1, 0)));
  printf("send %s, ", answer(send(local, "x", 1, 0)));
  printf("listen without a name: %s, ", answer(listen(lone, 1)));
  printf("shutdown: %s, ", answer(shutdown(lone, SHUT_WR)));
  printf("a wrong way: %s\n", answer(shutdown(client, 7)));
}
static void copies(void) {
  int server = listening(here(0), 4);
  struct address to = name_of(server);
  int copy = must(dup(server), "dup");
  must(fcntl(copy, F_SETFL, O_NONBLOCK), "fcntl");
  printf("one state for both: %s, ", answer(accept(server, NULL, NULL)));
  close(server);
  int client = must(connected(to), "connect");
  waits_for(copy, POLLIN, PATIENCE_MS);
  int taken = must(accept(copy, NULL, NULL), "accept");
  int second = must(dup(taken), "dup");
  close(taken);
  send_all(second, "answer", 6);
  char some[16] = {0};
  recv(client, some, 6, MSG_WAITALL);
  printf("the copy serves: %s\n", some);
  send_all(client, "question", 8);
  shutdown(client, SHUT_WR);
  recv(second, some, 8, MSG_WAITALL);
  printf("it hears: %s, the end: %d, ", some, hear(second) == 0);
  shutdown(second, SHUT_WR);
  printf("the client hears the end: %d, write: %s\n", hear(client) == 0, answer(write(second, "x", 1)));
  close(second);
  close(copy);
  printf("without the last copy: %s\n", connected(to) < 0 ? error_name(errno) : "connected");
}
/* A program is killed while it waits for a connection. Its port is free at once. */
static void killed(void) {
  int line[2];
  must(pipe(line), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    int server = listening(here(0), 4);
    int port = port_of(name_of(server));
    must(write(line[1], &port, sizeof port), "write");
    accept(server, NULL, NULL);
    _exit(0);
  }
  int port;
  must(read(line[0], &port, sizeof port), "read");
  rest(AT_REST_MS);
  printf("taken: %s, ", answer(bind_to(socket_of(AF_INET, SOCK_STREAM), here(port))));
  send_to(child, SIGKILL);
  printf("%s, ", end_of(child));
  int server = listening(here(port), 1);
  printf("free: %d\n", port_of(name_of(server)) == port);
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "ready") == 0) ready();
  if (strcmp(scene, "wrong") == 0) wrong();
  if (strcmp(scene, "reasons") == 0) reasons();
  if (strcmp(scene, "copies") == 0) copies();
  if (strcmp(scene, "killed") == 0) killed();
  return 0;
}
