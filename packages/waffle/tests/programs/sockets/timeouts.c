/* SO_RCVTIMEO and SO_SNDTIMEO: when a wait ends, and that one long send has one time for all of it. */
#include "common.h"
#include <signal.h>

enum { SMALL = 16 * KIB, MUCH = 4 * KIB * KIB, STEP = 4 * KIB, STEP_MS = 20, TIME_MS = 200 };
static unsigned char bytes[MUCH];

/*
 * The other side takes a little again and again, so the send goes on all the time. All of it would take 20 s. With
 * a new time for each piece it would end only then.
 */
static void long_send(void) {
  int server = socket_of(AF_INET, SOCK_STREAM);
  set_number(server, SO_RCVBUF, SMALL);
  must(bind_to(server, here(0)), "bind");
  must(listen(server, 1), "listen");
  int client = socket_of(AF_INET, SOCK_STREAM);
  set_number(client, SO_SNDBUF, SMALL);
  must(connect_to(client, name_of(server)), "connect");
  int taken = must(accept(server, NULL, NULL), "accept");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(client);
    while (recv(taken, bytes, STEP, 0) > 0) rest(STEP_MS);
    _exit(0);
  }
  close(taken);
  set_time(client, SO_SNDTIMEO, TIME_MS);
  ssize_t sent = send(client, bytes, MUCH, 0);
  printf("a part in time: %d, ", sent > 0 && sent < MUCH);
  close(client);
  puts(end_of(child));
}
static void nothing_in_time(void) {
  int ends[2];
  char what;
  connection("unix", ends);
  set_time(ends[0], SO_RCVTIMEO, 50);
  /* It reads back as whole ticks of the kernel's clock. With 100, 250, 300 and 1000 in a second, 80 ms are that. */
  set_time(ends[0], SO_SNDTIMEO, 80);
  struct timeval time;
  socklen_t length = sizeof time;
  must(getsockopt(ends[0], SOL_SOCKET, SO_SNDTIMEO, &time, &length), "getsockopt");
  printf("the time: %d us, ", (int)time.tv_usec);
  int64_t before = now_ms();
  printf("receive: %s, ", answer(recv(ends[0], &what, 1, 0)));
  printf("not before: %d, read: %s, ", now_ms() - before >= 49, answer(read(ends[0], &what, 1)));
  fill_up(ends[0], 0);
  printf("send: %s, ", answer(send(ends[0], "x", 1, 0)));
  printf("write: %s\n", answer(write(ends[0], "x", 1)));
  int server = listening(here(0), 1);
  set_time(server, SO_RCVTIMEO, 50);
  printf("accept: %s, ", answer(accept(server, NULL, NULL)));
  int full = listening(nowhere("full", 4), 0);
  must(connected(nowhere("full", 4)), "connect");
  int late = socket_of(AF_UNIX, SOCK_STREAM);
  set_time(late, SO_SNDTIMEO, 50);
  printf("connect: %s, ", answer(connect_to(late, nowhere("full", 4))));
  close(full);
  int port = socket_of(AF_INET, SOCK_DGRAM);
  must(bind_to(port, here(0)), "bind");
  set_time(port, SO_RCVTIMEO, 50);
  printf("a datagram: %s\n", answer(recv(port, &what, 1, 0)));
}
/* A call that doesn't wait has nothing to do with the times, however short or long they are. */
static void without_waiting(void) {
  enum { COUNT = 48 * KIB };
  int ends[2];
  connection("unix", ends);
  set_time(ends[0], SO_RCVTIMEO, 1);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    fill(bytes, 0, COUNT);
    send_all(ends[1], bytes, COUNT);
    _exit(0);
  }
  puts(end_of(child));
  ssize_t count = recv(ends[0], bytes, COUNT, MSG_DONTWAIT | MSG_WAITALL);
  printf("a short time takes nothing away: %s, right %d\n", answer(count), is_right(bytes, 0, COUNT));
  set_time(ends[0], SO_RCVTIMEO, 1000 * MS_US);
  set_time(ends[0], SO_SNDTIMEO, 1000 * MS_US);
  must(fcntl(ends[0], F_SETFL, O_NONBLOCK), "fcntl");
  int64_t before = now_ms();
  printf("receive: %s, ", answer(recv(ends[0], bytes, 1, 0)));
  size_t filled = fill_up(ends[0], 0);
  printf("a part is sent: %d, then %s, ", filled > 0, answer(send(ends[0], "x", 1, 0)));
  printf("at once: %d\n", now_ms() - before < PATIENCE_MS);
}
/* Whoever is taken over TCP has the times of its listener from the start. */
static void of_listener(void) {
  int server = listening(here(0), 1);
  set_time(server, SO_RCVTIMEO, 50);
  must(connected(name_of(server)), "connect");
  int taken = must(accept(server, NULL, NULL), "accept");
  char what;
  printf("one that was taken: %s\n", comes(taken, 0) ? "?" : answer(recv(taken, &what, 1, 0)));
}
/* Whatever is no time leaves the one before. A time below zero is taken, and reads back as none. */
static void unusual(void) {
  static const struct timeval times[] = {{0, -1}, {0, 1000000}, {-1, -1}, {-1, 1000000}, {-1, 0}, {-7, 999999}};
  static const int options[] = {SO_RCVTIMEO, SO_SNDTIMEO};
  int ends[2];
  connection("unix", ends);
  for (int which = 0; which < 2; which++) {
    printf("%s:", which == 0 ? "SO_RCVTIMEO" : "SO_SNDTIMEO");
    for (size_t at = 0; at < sizeof times / sizeof *times; at++) {
      set_time(ends[0], options[which], 7000);
      printf(" %s", answer(setsockopt(ends[0], SOL_SOCKET, options[which], &times[at], sizeof times[at])));
      struct timeval now = {99, 99};
      socklen_t length = sizeof now;
      must(getsockopt(ends[0], SOL_SOCKET, options[which], &now, &length), "getsockopt");
      printf(" %d+%d%s", (int)now.tv_sec, (int)now.tv_usec, at + 1 < sizeof times / sizeof *times ? "," : "\n");
    }
  }
}
static void set_below_zero(int fd, int option) {
  struct timeval time = {-1, 0};
  must(setsockopt(fd, SOL_SOCKET, option, &time, sizeof time), "setsockopt");
}
/* With a time below zero no call waits. Each of these would wait for ever if it were like no time. */
static void below_zero(void) {
  int ends[2];
  char some[8];
  connection("unix", ends);
  set_below_zero(ends[0], SO_RCVTIMEO);
  set_below_zero(ends[0], SO_SNDTIMEO);
  printf("receive: %s, read: %s, ", answer(recv(ends[0], some, 1, 0)), answer(read(ends[0], some, 1)));
  send_all(ends[1], "abc", 3);
  printf("a part of all: %s, ", answer(recv(ends[0], some, sizeof some, MSG_WAITALL)));
  fill_up(ends[0], 0);
  printf("send: %s, ", answer(send(ends[0], "x", 1, 0)));
  printf("write: %s\n", answer(write(ends[0], "x", 1)));
  int port = socket_of(AF_INET, SOCK_DGRAM);
  must(bind_to(port, here(0)), "bind");
  set_below_zero(port, SO_RCVTIMEO);
  printf("a datagram: %s, ", answer(recv(port, some, 1, 0)));
  int server = listening(here(0), 1);
  set_below_zero(server, SO_RCVTIMEO);
  printf("accept: %s, ", answer(accept(server, NULL, NULL)));
  must(connected(name_of(server)), "connect");
  must(waits_for(server, POLLIN, PATIENCE_MS), "poll");
  int taken = must(accept(server, NULL, NULL), "accept");
  printf("one that was taken: %s, ", answer(recv(taken, some, 1, 0)));
  int over = listening(nowhere("over", 4), 1);
  set_below_zero(over, SO_RCVTIMEO);
  must(shutdown(over, SHUT_RD), "shutdown");
  printf("accept when nobody will come: %s\n", answer(accept(over, NULL, NULL)));
  int full = listening(nowhere("full", 4), 0);
  must(connected(nowhere("full", 4)), "connect");
  int late = socket_of(AF_UNIX, SOCK_STREAM);
  set_below_zero(late, SO_SNDTIMEO);
  printf("connect to a full one: %s, ", answer(connect_to(late, nowhere("full", 4))));
  int busy = listening(here(0), 0);
  must(connected(name_of(busy)), "connect");
  int client = socket_of(AF_INET, SOCK_STREAM);
  set_below_zero(client, SO_SNDTIMEO);
  printf("over TCP: %s, ", answer(connect_to(client, name_of(busy))));
  printf("once more: %s, ", answer(connect_to(client, name_of(busy))));
  int silent = socket_of(AF_INET, SOCK_STREAM), refused = socket_of(AF_INET, SOCK_STREAM);
  must(bind_to(silent, here(0)), "bind");
  set_below_zero(refused, SO_SNDTIMEO);
  printf("to nobody: %s, ", answer(connect_to(refused, name_of(silent))));
  waits_for(refused, POLLOUT, PATIENCE_MS);
  printf("then: %s\n", answer(connect_to(refused, name_of(silent))));
  /* Zero is for ever again. */
  set_time(ends[0], SO_RCVTIMEO, 0);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    rest(AT_REST_MS);
    tell(ends[1], 'x');
    _exit(0);
  }
  printf("without a limit: %s, ", answer(recv(ends[0], some, 1, 0)));
  puts(end_of(child));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "long") == 0) long_send();
  if (strcmp(scene, "nothing") == 0) nothing_in_time();
  if (strcmp(scene, "without") == 0) without_waiting();
  if (strcmp(scene, "listener") == 0) of_listener();
  if (strcmp(scene, "unusual") == 0) unusual();
  if (strcmp(scene, "below-zero") == 0) below_zero();
  return 0;
}
