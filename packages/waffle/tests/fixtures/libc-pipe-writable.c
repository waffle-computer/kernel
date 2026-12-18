// When poll(2) and epoll(7) call a pipe writable, a write of PIPE_BUF bytes goes in, and a reader
// that empties a full pipe a few bytes at a time makes one edge for EPOLLET.
// The same program runs on Linux; both print libc-pipe-writable.expected.
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <sys/epoll.h>
#include "libc-fixture.h"

enum { PIPE_BYTES = 65536, SIP = 100 };

static char buffer[PIPE_BYTES];
static int ends[2];

static void open_pipe(void) {
  check(pipe(ends) == 0, "pipe");
  for (int end = 0; end < 2; end++)
    check(fcntl(ends[end], F_SETFL, O_NONBLOCK) == 0, "set O_NONBLOCK");
}

static void close_pipe(void) {
  check(close(ends[0]) == 0 && close(ends[1]) == 0, "close pipe");
}

static int writable(void) {
  struct pollfd entry = {ends[1], POLLOUT, 0};
  check(poll(&entry, 1, 0) >= 0, "poll");
  return (entry.revents & POLLOUT) != 0;
}

// Print what poll says, then whether PIPE_BUF bytes go in.
static void report(const char *what, int bytes) {
  int ready = writable();
  ssize_t count = write(ends[1], buffer, PIPE_BUF);
  check(count == PIPE_BUF || (count == -1 && errno == EAGAIN), "write PIPE_BUF");
  say("%s %d: writable %d, write %s\n", what, bytes, ready, count < 0 ? "EAGAIN" : "PIPE_BUF");
}

static void test_filled(void) {
  static const int levels[] = {0, 1, 4096, 61439, 61440, 61441, 65535, 65536};
  for (size_t at = 0; at < sizeof levels / sizeof *levels; at++) {
    open_pipe();
    if (levels[at])
      check(write(ends[1], buffer, levels[at]) == levels[at], "fill");
    report("filled", levels[at]);
    close_pipe();
  }
}

static void test_drained(void) {
  static const int levels[] = {1, 10, 4095, 4096, 4097, 65536};
  for (size_t at = 0; at < sizeof levels / sizeof *levels; at++) {
    open_pipe();
    check(write(ends[1], buffer, PIPE_BYTES) == PIPE_BYTES, "fill");
    check(read(ends[0], buffer, levels[at]) == levels[at], "drain");
    report("drained", levels[at]);
    close_pipe();
  }
}

static void test_edges(void) {
  open_pipe();
  int watch = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLOUT | EPOLLET};
  check(watch >= 0 && epoll_ctl(watch, EPOLL_CTL_ADD, ends[1], &event) == 0, "watch");
  say("empty pipe: %d event\n", epoll_wait(watch, &event, 1, 0));
  check(write(ends[1], buffer, PIPE_BYTES) == PIPE_BYTES, "fill");
  check(write(ends[1], buffer, 1) == -1 && errno == EAGAIN, "full");
  say("full pipe: %d events\n", epoll_wait(watch, &event, 1, 0));
  int edges = 0, first = 0;
  for (int freed = 0; freed < PIPE_BYTES;) {
    ssize_t count = read(ends[0], buffer, SIP);
    check(count > 0, "sip");
    freed += count;
    if (epoll_wait(watch, &event, 1, 0) != 1)
      continue;
    edges++;
    if (!first)
      first = freed;
  }
  say("emptied in sips of %d: %d edge, at %d bytes\n", SIP, edges, first);
  check(close(watch) == 0, "close epoll");
  close_pipe();
}

int main(void) {
  test_filled();
  test_drained();
  test_edges();
  return 0;
}
