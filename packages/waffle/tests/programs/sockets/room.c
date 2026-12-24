/* A connection whose other end doesn't read fills up, and a send that waits goes on when there is room again. */
#include "common.h"
#include <signal.h>

enum { MUCH = 4 * KIB * KIB };
static unsigned char bytes[MUCH];
static int ends[2];

static void fills(const char *kind) {
  connection(kind, ends);
  fill(bytes, 0, MUCH);
  ssize_t first = send(ends[0], bytes, MUCH, MSG_DONTWAIT);
  size_t sent = first + fill_up(ends[0], first);
  printf("%s: a part went: %d, then %s, ", kind, first > 0 && first < MUCH, answer(send(ends[0], bytes, 1, MSG_DONTWAIT)));
  printf("%s, ", state_of(ends[0]));
  fflush(stdout);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(ends[0]);
    rest(AT_REST_MS);
    size_t got = drain(ends[1], 0);
    printf("all came in order: %d\n", got == sent + MUCH && errno == 0);
    fflush(stdout);
    _exit(0);
  }
  close(ends[1]);
  printf("room again: %d, ", (waits_for(ends[0], POLLOUT, PATIENCE_MS) & POLLOUT) != 0);
  fflush(stdout);
  fill(bytes, sent, MUCH);
  /* All of it, although there is never room for so much at once. */
  ssize_t rest_of_it = write(ends[0], bytes, MUCH);
  close(ends[0]);
  const char *end = end_of(child);
  printf("a write that waited: %s, %s\n", answer(rest_of_it), end);
}
/* One end is shut to write. It can still read, and the room of the other way is its own. */
static void one_way(const char *kind) {
  connection(kind, ends);
  fill_up(ends[0], 0);
  tell(ends[1], 'x');
  printf("%s: the other way is free: %c, ", kind, hear(ends[0]));
  shutdown(ends[1], SHUT_WR);
  printf("its end: %d, a full one: %s\n", hear(ends[0]) == 0, state_of(ends[0]));
}

int main(int count, char **args) {
  begin();
  if (strcmp(args[1], "fills") == 0) fills(args[2]);
  if (strcmp(args[1], "one-way") == 0) one_way(args[2]);
  return 0;
}
