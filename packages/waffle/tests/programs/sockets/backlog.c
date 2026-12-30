/* Programs that connect to a listener whose queue is full wait for room, or hear that it has gone. */
#include "common.h"
#include <signal.h>

enum { SURELY_AT_REST_MS = 1500, WAKE_MS = 5000, ROUNDS = 3 };
static const char *const PATH = "s";
static int line;

/* Fills the queue, and answers how many connections were in it at the end. */
static int fill_queue(void) {
  for (int count = 0;; count++) {
    int fd = socket_of(AF_UNIX, SOCK_STREAM);
    must(fcntl(fd, F_SETFL, O_NONBLOCK), "fcntl");
    if (connect_to(fd, at_path(PATH)) == 0) continue;
    if (errno != EAGAIN) give_up("a full queue");
    close(fd);
    return count;
  }
}
/* A child that connects and says how that ended: `c`, or `r` for a refusal. */
static pid_t comer(int server, const char *path, char letter) {
  int ends[2];
  must(pipe(ends), "pipe");
  pid_t child = must(fork(), "fork");
  if (child != 0) {
    close(ends[1]);
    line = ends[0];
    hear(line);
    return child;
  }
  close(server);
  int fd = socket_of(AF_UNIX, SOCK_STREAM);
  tell(ends[1], 'b');
  int result = connect_to(fd, at_path(path));
  if (result == 0) tell(fd, letter);
  tell(ends[1], result == 0 ? 'c' : errno == ECONNREFUSED ? 'r' : '?');
  _exit(0);
}
static int still_waits(void) { return !comes(line, AT_REST_MS); }
/* One that waits for longer is killed, so that the case ends. */
static char ends_within(pid_t child, int ms) {
  if (comes(line, ms)) return hear(line);
  send_to(child, SIGKILL);
  return '-';
}
static char ends_with(pid_t child) { return ends_within(child, PATIENCE_MS); }
static void take(int server) { must(accept(server, NULL, NULL), "accept"); }

static void size(void) {
  for (int backlog = 0; backlog < 4; backlog++) {
    int server = listening(at_path(PATH), backlog);
    printf("%d: %d wait\n", backlog, fill_queue());
    close(server);
    unlink(PATH);
  }
}
static void taken(void) {
  int server = listening(at_path(PATH), 1);
  int most = fill_queue();
  pid_t child = comer(server, PATH, 'x');
  printf("one more waits: %d, ", still_waits());
  take(server);
  printf("until one is taken: %c, ", ends_with(child));
  printf("the queue is full again: %d, %s\n", fill_queue() == 0, end_of(child));
  for (int at = 1; at < most; at++) take(server);
  printf("it is the last one: %c\n", hear(must(accept(server, NULL, NULL), "accept")));
}
/*
 * Whoever comes after the second `listen` finds room, and so does one that something else wakes. So the wait has to have
 * begun here, and the wake has to come soon, each time.
 */
static int is_let_in(void) {
  int server = listening(at_path(PATH), 1);
  fill_queue();
  pid_t child = comer(server, PATH, 'x');
  printf("it waits: %d, ", !comes(line, SURELY_AT_REST_MS));
  must(listen(server, 8), "listen");
  char how = ends_within(child, WAKE_MS);
  printf("until the queue is longer: %c, %s\n", how, end_of(child));
  close(server);
  unlink(PATH);
  return how == 'c';
}
static void longer(void) {
  for (int round = 0; round < ROUNDS; round++)
    if (!is_let_in()) return;
}
static void shorter(void) {
  int server = listening(at_path(PATH), 2);
  fill_queue();
  must(listen(server, 1), "listen");
  pid_t child = comer(server, PATH, 'x');
  printf("it waits: %d, ", still_waits());
  take(server);
  printf("one is taken, and it still waits: %d, ", still_waits());
  take(server);
  printf("one more: %c, ", ends_with(child));
  puts(end_of(child));
}
static void gone(void) {
  int server = listening(at_path(PATH), 1);
  fill_queue();
  pid_t child = comer(server, PATH, 'x');
  printf("it waits: %d, ", still_waits());
  close(server);
  printf("until the listener closes: %c, ", ends_with(child));
  puts(end_of(child));
}
/* One of two that wait is killed. The room goes to the other one. */
static void killed(void) {
  int server = listening(at_path(PATH), 1);
  fill_queue();
  pid_t first = comer(server, PATH, '1');
  int waits = still_waits();
  send_to(first, SIGKILL);
  printf("the first one waits: %d, %s, ", waits, end_of(first));
  pid_t second = comer(server, PATH, '2');
  printf("the second one waits: %d, ", still_waits());
  take(server);
  printf("then not: %c, ", ends_with(second));
  puts(end_of(second));
}
static void two_names(void) {
  must(symlink(PATH, "link"), "symlink");
  int server = listening(at_path(PATH), 1);
  int most = fill_queue();
  pid_t first = comer(server, PATH, '1');
  int first_line = line;
  pid_t second = comer(server, "link", '2');
  printf("both wait: %d, ", still_waits() && !comes(first_line, 0));
  for (int at = 0; at < most; at++) take(server);
  int one = hear(must(accept(server, NULL, NULL), "accept")), two = hear(must(accept(server, NULL, NULL), "accept"));
  printf("both come: %d, ", one + two == '1' + '2');
  printf("%s, ", end_of(first));
  puts(end_of(second));
}

/* A timeout ends the call. The same connection completes after accept makes room. */
static void pending_tcp(void) {
  int server = listening(here(0), 0);
  struct address to = name_of(server);
  must(connected(to), "first client");
  int client = socket_of(AF_INET, SOCK_STREAM);
  set_time(client, SO_SNDTIMEO, AT_REST_MS);
  printf("connect: %s, ", answer(connect_to(client, to)));
  int copy = must(dup(client), "dup");
  must(fcntl(copy, F_SETFL, O_NONBLOCK), "nonblocking");
  printf("pending: %s, ", state_of(copy));
  int again = connect_to(copy, to);
  printf("again: %s\n", again < 0 && errno == EALREADY ? "EALREADY" : answer(again));
  take(server);
  if (waits_for(client, POLLOUT, PATIENCE_MS) != POLLOUT) give_up("poll");
  tell(copy, 'x');
  printf("after accept: %c\n", hear(must(accept(server, NULL, NULL), "second client")));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "pending-tcp") == 0) pending_tcp();
  if (strcmp(scene, "size") == 0) size();
  if (strcmp(scene, "taken") == 0) taken();
  if (strcmp(scene, "longer") == 0) longer();
  if (strcmp(scene, "shorter") == 0) shorter();
  if (strcmp(scene, "gone") == 0) gone();
  if (strcmp(scene, "killed") == 0) killed();
  if (strcmp(scene, "two-names") == 0) two_names();
  return 0;
}
