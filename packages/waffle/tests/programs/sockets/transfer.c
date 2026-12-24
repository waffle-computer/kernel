/* How much one receive gives: with MSG_WAITALL, MSG_PEEK and MSG_DONTWAIT, across an end and a timeout. */
#include "common.h"
#include <signal.h>

enum { PIECE = 64 * KIB, PIECES = 20, ALL = PIECE * PIECES };
static unsigned char bytes[ALL + 1];
static int ends[2];

/* A child that writes into the other end while the first process waits. */
static pid_t beside(void (*work)(int)) {
  pid_t child = must(fork(), "fork");
  if (child != 0) {
    close(ends[1]);
    return child;
  }
  close(ends[0]);
  work(ends[1]);
  _exit(0);
}
static void writes_much(int to) {
  for (int at = 0; at < PIECES; at++) {
    fill(bytes, at * PIECE, PIECE);
    send_all(to, bytes, PIECE);
  }
}
static void writes_parts(int to) {
  send_all(to, "abc", 3);
  rest(AT_REST_MS);
  send_all(to, "def", 3);
  rest(AT_REST_MS);
  send_all(to, "short", 5);
}
static ssize_t receive(size_t count, int flags) {
  memset(bytes, 0, count);
  return recv(ends[0], bytes, count, flags);
}

static void whole(const char *kind) {
  connection(kind, ends);
  pid_t child = beside(writes_much);
  ssize_t count = receive(ALL, MSG_WAITALL);
  printf("%s: one receive for %d waits for all: %s, right %d, ", kind, ALL, answer(count), is_right(bytes, 0, ALL));
  printf("then the end: %s, ", answer(receive(1, MSG_WAITALL)));
  puts(end_of(child));
}
static void parts(const char *kind) {
  connection(kind, ends);
  pid_t child = beside(writes_parts);
  ssize_t count = receive(6, MSG_WAITALL);
  printf("%s: in two parts: %s %.6s, ", kind, answer(count), bytes);
  count = receive(8, MSG_WAITALL);
  printf("up to the end: %s %.5s, ", answer(count), bytes);
  printf("at the end: %s, ", answer(receive(8, MSG_WAITALL)));
  puts(end_of(child));
}
/* Waits until all of it is there, without taking any. */
static ssize_t looks(size_t count) {
  ssize_t seen = 0;
  for (int64_t until = now_ms() + PATIENCE_MS; seen < (ssize_t)count && now_ms() < until; rest(1))
    seen = receive(count, MSG_PEEK | MSG_DONTWAIT);
  return seen;
}
static size_t queued;
static void writes_queued(int to) {
  fill(bytes, 0, queued);
  send_all(to, bytes, queued);
  char what;
  recv(to, &what, 1, 0);
}
static void waiting(const char *kind, size_t count, size_t wanted, int flags) {
  queued = count;
  connection(kind, ends);
  set_number(ends[1], SO_SNDBUF, ALL);
  pid_t child = beside(writes_queued);
  ssize_t seen = looks(count);
  int right = is_right(bytes, 0, count);
  if (seen < (ssize_t)count) {
    printf("%s: %zu wait, but a look sees %s\n", kind, count, answer(seen));
    exit(1);
  }
  ssize_t taken = receive(wanted, flags);
  printf("%s: %zu wait, a look sees %s, right %d. A receive for %zu gives %s, right %d, ", kind, count, answer(seen),
         right, wanted, answer(taken), is_right(bytes, 0, taken));
  size_t rest_of_it = count - taken;
  printf("%zu stay: %d, ", rest_of_it, rest_of_it == 0 || (looks(rest_of_it) == (ssize_t)rest_of_it && is_right(bytes, taken, rest_of_it)));
  close(ends[0]);
  puts(end_of(child));
}
static void waits(const char *kind, size_t most) {
  size_t less = most / 4 * 3, more = most / 4 * 5;
  waiting(kind, most, most, MSG_DONTWAIT | MSG_WAITALL);
  waiting(kind, less, most, MSG_DONTWAIT | MSG_WAITALL);
  waiting(kind, less, most, MSG_DONTWAIT);
  waiting(kind, more, most, MSG_DONTWAIT);
  waiting(kind, more, more, MSG_WAITALL);
}
static void at_once(const char *kind) {
  connection(kind, ends);
  printf("%s: nothing is there: %s, ", kind, answer(receive(9, MSG_DONTWAIT | MSG_WAITALL)));
  printf("%s, ", answer(receive(9, MSG_DONTWAIT | MSG_PEEK)));
  printf("%s, ", answer(receive(9, MSG_DONTWAIT)));
  send_all(ends[1], "abc", 3);
  waits_for(ends[0], POLLIN, PATIENCE_MS);
  printf("a look for more: %s, ", answer(receive(9, MSG_PEEK)));
  printf("without waiting: %s, ", answer(receive(9, MSG_DONTWAIT | MSG_WAITALL)));
  send_all(ends[1], "abcdef", 6);
  waits_for(ends[0], POLLIN, PATIENCE_MS);
  printf("two of six: %s %.2s, ", answer(receive(2, 0)), bytes);
  printf("the others: %s %.4s\n", answer(receive(9, 0)), bytes);
}
static void late(const char *kind) {
  connection(kind, ends);
  set_time(ends[0], SO_RCVTIMEO, 50);
  printf("%s: nothing in time: %s, ", kind, answer(receive(9, 0)));
  printf("%s, ", answer(receive(9, MSG_WAITALL)));
  send_all(ends[1], "ab", 2);
  waits_for(ends[0], POLLIN, PATIENCE_MS);
  printf("a part in time: %s %.2s, ", answer(receive(9, MSG_WAITALL)), bytes);
  /* Its own timeout is much longer than anybody waits. */
  set_time(ends[0], SO_RCVTIMEO, 1000 * MS_US);
  int64_t before = now_ms();
  printf("without waiting: %s, at once %d\n", answer(receive(9, MSG_DONTWAIT)), now_ms() - before < PATIENCE_MS);
}
/* One end is shut to read. The other one doesn't hear that its peer has ended. */
static void shut_to_read(void) {
  connection("tcp", ends);
  shutdown(ends[0], SHUT_RD);
  printf("read: %s, the other one: %s, ", answer(receive(9, 0)), state_of(ends[1]));
  printf("no end there: %s, ", answer(recv(ends[1], bytes, 1, MSG_DONTWAIT)));
  send_all(ends[0], "out", 3);
  printf("write goes on: %s, ", answer(recv(ends[1], bytes, 9, 0)));
  shutdown(ends[0], SHUT_WR);
  printf("then not: %s, and an end: %s\n", answer(send(ends[0], "x", 1, 0)), answer(recv(ends[1], bytes, 1, 0)));
}
static void shut_to_write(const char *kind) {
  connection(kind, ends);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(ends[0]);
    int events = waits_for(ends[1], POLLIN, PATIENCE_MS);
    printf("%s: the end wakes a poll: %d, read: %s, ", kind, (events & POLLIN) != 0, answer(recv(ends[1], bytes, 1, 0)));
    printf("write goes on: %s\n", answer(send(ends[1], "after", 5, 0)));
    fflush(stdout);
    _exit(0);
  }
  close(ends[1]);
  rest(AT_REST_MS);
  shutdown(ends[0], SHUT_WR);
  const char *end = end_of(child);
  printf("%s, it came: %s, ", end, answer(receive(9, MSG_WAITALL)));
  printf("write: %s\n", answer(send(ends[0], "x", 1, 0)));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1], *kind = args[2];
  if (strcmp(scene, "whole") == 0) whole(kind);
  if (strcmp(scene, "parts") == 0) parts(kind);
  if (strcmp(scene, "waits") == 0) waits(kind, atoi(args[3]) * KIB);
  if (strcmp(scene, "at-once") == 0) at_once(kind);
  if (strcmp(scene, "late") == 0) late(kind);
  if (strcmp(scene, "shut-to-read") == 0) shut_to_read();
  if (strcmp(scene, "shut-to-write") == 0) shut_to_write(kind);
  return 0;
}
