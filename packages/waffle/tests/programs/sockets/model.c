/*
 * Many random sequences of calls on both ends of a connection, beside a model of what each has to answer: every byte
 * once and in order, `EAGAIN` only when nothing is there, one end, one reset, and then `EPIPE`.
 */
#include "common.h"
#include <signal.h>

enum { SEQUENCES = 150, STEPS = 60, MOST = 9000, LOG = 4000 };
static unsigned char some[MOST];
struct side {
  int fd;
  /* What it has sent and what it has read. */
  size_t sent, got;
  int is_shut, saw_end;
};
static struct side sides[2];
static int tcp;
static unsigned seed, sequence;
static char log_of[LOG];
static size_t logged;

static unsigned chance(unsigned below) {
  seed ^= seed << 13;
  seed ^= seed >> 17;
  seed ^= seed << 5;
  return seed % below;
}
static void wrong(const char *what, long long is) {
  printf("sequence %u: %s: %lld %s after%s\n", sequence, what, is, error_name(errno), log_of);
  exit(1);
}
static void note(const char *what, int side, long long count) {
  logged += snprintf(log_of + logged, logged < LOG ? LOG - logged : 0, " %s%d:%lld", what, side, count);
  if (logged > LOG) logged = LOG;
}
static size_t waiting(int reader) { return sides[!reader].sent - sides[reader].got; }
static void sends(int at) {
  struct side *side = &sides[at];
  size_t count = 1 + chance(chance(4) ? 200 : MOST - 1);
  fill(some, side->sent, count);
  ssize_t went = send(side->fd, some, count, MSG_DONTWAIT);
  note("s", at, went);
  if (side->is_shut) {
    if (went != -1 || errno != EPIPE) wrong("a send after the end", went);
    return;
  }
  /* Nobody can say how much room there is. But an empty connection has some. */
  if (went == -1 && errno == EAGAIN && waiting(!at) > 0) return;
  if (went <= 0 || went > (ssize_t)count) wrong("a send", went);
  side->sent += went;
}
static void receives(int at, int flags) {
  struct side *side = &sides[at];
  size_t count = 1 + chance(chance(4) ? 300 : MOST - 1), there = waiting(at);
  int is_over = sides[!at].is_shut && there == 0;
  /* What was sent may be on its way for a moment. */
  if (there > 0 || is_over) waits_for(side->fd, POLLIN, PATIENCE_MS);
  ssize_t got = recv(side->fd, some, count, flags | MSG_DONTWAIT);
  note(flags & MSG_PEEK ? "p" : "r", at, got);
  if (is_over) {
    if (got != 0) wrong("a receive at the end", got);
    side->saw_end = 1;
    return;
  }
  if (there == 0) {
    if (got != -1 || errno != EAGAIN) wrong("a receive of nothing", got);
    return;
  }
  if (got <= 0 || got > (ssize_t)count || got > (ssize_t)there) wrong("a receive", got);
  if (!is_right(some, side->got, got)) wrong("the bytes", got);
  if (!(flags & MSG_PEEK)) side->got += got;
}
static void shuts(int at) {
  if (shutdown(sides[at].fd, SHUT_WR) != 0) wrong("shutdown", at);
  note("e", at, 0);
  sides[at].is_shut = 1;
}
/* One side closes. The other one gets what is left, then a reset if the first one didn't read all, and an end. */
static void closes(int at) {
  struct side *other = &sides[!at];
  size_t unread = waiting(at), left = waiting(!at);
  /* A reset of TCP may overtake what is still on its way, and comes to nobody who has heard the end already. */
  int may_lose = tcp && unread > 0;
  int is_reset = unread > 0 && !(may_lose && sides[at].is_shut);
  if (unread > 0) waits_for(sides[at].fd, POLLIN, PATIENCE_MS);
  close(sides[at].fd);
  note("c", at, unread);
  size_t got = drain(other->fd, other->got);
  int end = errno;
  if (may_lose ? got > left : got != left) wrong("what was left", got);
  if (end != (is_reset ? ECONNRESET : 0) && !(may_lose && end == ECONNRESET)) wrong("how it ended", unread);
  if (recv(other->fd, some, 1, 0) != 0) wrong("after the end", 0);
  /* A TCP peer that has gone answers the first bytes with a reset, so only a later send surely fails. */
  if (!tcp && (send(other->fd, some, 1, 0) != -1 || errno != EPIPE)) wrong("a send to nobody", 0);
  close(other->fd);
}
static void run(const char *kind) {
  int ends[2];
  connection(kind, ends);
  for (int at = 0; at < 2; at++) sides[at] = (struct side){.fd = ends[at]};
  logged = 0;
  log_of[0] = 0;
  for (int step = 0; step < STEPS; step++) {
    int at = chance(2);
    unsigned what = chance(100);
    if (what < 45) sends(at);
    else if (what < 85) receives(at, 0);
    else if (what < 98) receives(at, MSG_PEEK);
    /* When both ways have ended, a TCP connection is over, and Linux has nothing left to shut. */
    else if (!sides[!at].is_shut) shuts(at);
  }
  closes(chance(2));
}

int main(int count, char **args) {
  begin();
  tcp = is_tcp(args[1]);
  size_t bytes = 0;
  int resets = 0;
  for (sequence = 1; sequence <= SEQUENCES; sequence++) {
    seed = sequence * 2654435761u;
    run(args[1]);
    bytes += sides[0].sent + sides[1].sent;
    resets += waiting(0) > 0 && waiting(1) > 0;
  }
  printf("%s: %d sequences are right, with much data: %d, and unread data at the end: %d\n", args[1], SEQUENCES,
         bytes > SEQUENCES * MOST, resets > 10);
  return 0;
}
