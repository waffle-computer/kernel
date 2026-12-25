/*
 * A long write whose other side goes away in the middle: how much it says, how many SIGPIPE came with it, and the same of the
 * next two. Only for a pipe a signal comes beside a part.
 */
#include "common.h"
#include <signal.h>

enum { LONG = 4 * KIB * KIB, SOME = 5000, ROOM = 64 * KIB };
static char bytes[LONG];
static volatile sig_atomic_t signals;
static void on_pipe(int signal) { signals++; }

static const char *const TCP[] = {"close", "read, close", "shut, close", "read, shut, close", "reset", "own side", NULL};
static const char *const LOCAL[] = {"close", "read, close", "shut, close", "read, shut, close", "reset", "shut to read", NULL};
static const char *const PIPE[] = {"close", "read, close", NULL};

static void ends_of(const char *kind, int ends[2]) {
  if (strcmp(kind, "pipe") != 0) {
    connection(kind, ends);
    /* Linux would take more and more. */
    set_number(ends[0], SO_SNDBUF, ROOM);
    return;
  }
  int both[2];
  must(pipe(both), "pipe");
  ends[0] = both[1];
  ends[1] = both[0];
}
/* As soon as something comes, the write is under way, and it has more than there is room for. */
static void leave(const char *how, int here, int there) {
  if (!comes(there, PATIENCE_MS)) give_up("the first bytes");
  rest(AT_REST_MS);
  if (strstr(how, "read,")) must(read(there, bytes, SOME), "read");
  if (strstr(how, "shut,")) must(shutdown(there, SHUT_WR), "shutdown");
  if (strcmp(how, "shut to read") == 0) {
    must(shutdown(there, SHUT_RD), "shutdown");
    /* It ends with bytes unread. The write has to come back before that. */
    rest(AT_REST_MS);
  }
  if (strcmp(how, "own side") == 0) must(shutdown(here, SHUT_WR), "shutdown");
  if (strcmp(how, "reset") == 0) {
    struct linger none = {1, 0};
    must(setsockopt(there, SOL_SOCKET, SO_LINGER, &none, sizeof none), "setsockopt");
  }
  _exit(0);
}
static const char *said(ssize_t count) { return count > 0 && count < LONG ? "a part" : answer(count); }
static void cut(const char *kind, const char *how, int is_send) {
  int ends[2];
  ends_of(kind, ends);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    if (strcmp(how, "own side") != 0) close(ends[0]);
    leave(how, ends[0], ends[1]);
  }
  /* The other side ends with the child, unless the case is about this one. */
  if (strcmp(how, "own side") != 0) close(ends[1]);
  printf("%s, %s:", how, is_send ? "send" : "write");
  for (int time = 0; time < 3; time++) {
    signals = 0;
    size_t count = time == 0 ? LONG : 1;
    ssize_t went = is_send ? send(ends[0], bytes, count, 0) : write(ends[0], bytes, count);
    printf("%s %s, signals %d", time == 0 ? "" : ", then", said(went), (int)signals);
    if (time == 0) end_of(child);
  }
  printf("\n");
  close(ends[0]);
  if (strcmp(how, "own side") == 0) close(ends[1]);
}

int main(int count, char **args) {
  begin();
  signal(SIGPIPE, on_pipe);
  const char *kind = args[1];
  int is_pipe = strcmp(kind, "pipe") == 0;
  const char *const *ways = is_pipe ? PIPE : is_tcp(kind) ? TCP : LOCAL;
  for (; *ways; ways++)
    for (int is_send = 0; is_send < (is_pipe ? 1 : 2); is_send++) cut(kind, *ways, is_send);
  return 0;
}
