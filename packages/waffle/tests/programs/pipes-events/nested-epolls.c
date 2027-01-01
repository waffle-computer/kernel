/* An epoll that `poll` or another epoll waits for. */
#include "common.h"
#include <sys/epoll.h>
#include <netinet/in.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>

enum { BLOCK = 4096, SOON_MS = 50, LATE_MS = 24 * 3600 * 1000 };
static int counter, ends[2], timer, watching;

static void add(void) {
  const uint64_t one = 1;
  sure(write(counter, &one, sizeof one), "write");
}
static void take_all(void) {
  uint64_t value;
  sure(read(counter, &value, sizeof value), "read");
}
static void make_room(void) {
  static char block[BLOCK];
  sure(read(ends[0], block, sizeof block), "read");
}
static void fill(void) {
  static char block[BLOCK];
  while (write(ends[1], block, sizeof block) > 0) continue;
}

static const char *refused(int result) { return result < 0 ? error_name(errno) : "taken"; }
static int change(int events, int op, int fd, int bits) {
  struct epoll_event event = {.events = bits, .data.fd = fd};
  return epoll_ctl(events, op, fd, &event);
}
static int watch(int events, int fd, int bits) { return change(events, EPOLL_CTL_ADD, fd, bits); }
static int new_watch(int fd, int bits) {
  const int events = sure(epoll_create1(0), "epoll_create1");
  sure(watch(events, fd, bits), "epoll_ctl");
  return events;
}
/* The number that has news, or -1. */
static int told(int events) {
  struct epoll_event event;
  return epoll_wait(events, &event, 1, 0) == 1 ? event.data.fd : -1;
}

/* A child waits for an epoll, with `poll` or with an outer epoll, and `news` has to wake it. */
static const char *hears(int inner, int outer, void (*news)(void)) {
  int up[2];
  sure(pipe(up), "pipe");
  const pid_t child = checked(fork());
  if (child == 0) {
    struct epoll_event event;
    const int is_told = outer < 0 ? comes(inner, -1) : epoll_wait(outer, &event, 1, -1) == 1;
    tell(up[1], 'w');
    _exit(!is_told);
  }
  close(up[1]);
  rest(AT_REST_MS);
  news();
  const char *end = news_when_woken(child, up[0]);
  close(up[0]);
  return end;
}

/* The first news are taken from the counter itself, so the inner epoll doesn't hear that they are gone. */
static void again(int by_outer) {
  static const struct {
    const char *about;
    int bits, is_asked;
  } ways[] = {
      {"epoll_wait has told the first", EPOLLIN, 1},
      {"nobody has asked for it", EPOLLIN, 0},
      {"it tells only changes", EPOLLIN | EPOLLET, 0},
  };
  for (size_t at = 0; at < sizeof ways / sizeof *ways; at++) {
    counter = sure(eventfd(0, 0), "eventfd");
    const int inner = new_watch(counter, ways[at].bits);
    const int outer = by_outer ? new_watch(inner, EPOLLIN) : -1;
    printf("%s: %s", ways[at].about, hears(inner, outer, add));
    if (ways[at].is_asked && told(inner) != counter) printf(" (not told)");
    take_all();
    printf(", then %s\n", hears(inner, outer, add));
  }
}
static void by_poll(void) { again(0); }
static void by_outer(void) { again(1); }

static void room(void) {
  sure(pipe2(ends, O_NONBLOCK), "pipe");
  const int inner = new_watch(ends[1], EPOLLOUT);
  fill();
  printf("room: %s", hears(inner, -1, make_room));
  fill();
  printf(", then %s\n", hears(inner, -1, make_room));
}

/* Two of three have nothing to tell any more when somebody asks. */
static void some(void) {
  enum { ALL = 3 };
  int all[ALL];
  const int inner = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < ALL; at++) {
    counter = all[at] = sure(eventfd(0, 0), "eventfd");
    sure(watch(inner, counter, EPOLLIN), "epoll_ctl");
    add();
  }
  for (int at = 0; at < ALL - 1; at++) {
    counter = all[at];
    take_all();
  }
  printf("one is left: %d", comes(inner, 0));
  printf(", and it is the last: %d\n", told(inner) == all[ALL - 1]);
  counter = all[ALL - 1];
  take_all();
  counter = all[0];
  printf("the first again: %s", hears(inner, -1, add));
  printf(", and only that: %d", told(inner) == all[0]);
  take_all();
  printf(" %d\n", told(inner) == -1);
}

static void too_many(void) {
  enum { MANY = 600, FEW = 30, ROOM = 16 };
  struct epoll_event events[ROOM];
  counter = sure(eventfd(0, 0), "eventfd");
  const int inner = new_watch(counter, EPOLLIN), outer = new_watch(inner, EPOLLIN);
  const int other = sure(epoll_create1(0), "epoll_create1");
  int count = 1;
  while (count < MANY && watch(outer, sure(dup(inner), "dup"), EPOLLIN) == 0) count++;
  printf("in the end: %s, but not for a few: %d\n", error_name(errno), count > FEW);
  printf("in another epoll: %s\n", refused(watch(other, inner, EPOLLIN)));
  printf("one is changed: %s\n", refused(change(outer, EPOLL_CTL_MOD, inner, EPOLLIN | EPOLLONESHOT)));
  add();
  printf("they tell: %d", epoll_wait(outer, events, ROOM, 0));
  take_all();
  printf(", then %d\n", epoll_wait(outer, events, ROOM, 0));
  printf("one goes: %s", refused(change(outer, EPOLL_CTL_DEL, inner, 0)));
  printf(", and another one comes: %s\n", refused(watch(other, inner, EPOLLIN)));
}

/* How many events there are now, and when they are asked for again. */
static void say(const char *what, int events) {
  struct epoll_event event;
  const int first = epoll_wait(events, &event, 1, 0);
  printf(", %s: %d %d", what, first, epoll_wait(events, &event, 1, 0));
}
/* The outer epoll wants to hear only of changes, and the inner one has something to tell all the time. */
static void changes(void) {
  static const struct {
    const char *about;
    int bits, is_deep;
  } ways[] = {
      {"all news", EPOLLIN, 0},
      {"changes", EPOLLIN | EPOLLET, 0},
      {"one", EPOLLIN | EPOLLONESHOT, 0},
      {"all news, with an epoll between", EPOLLIN, 1},
  };
  for (size_t at = 0; at < sizeof ways / sizeof *ways; at++) {
    counter = sure(eventfd(0, 0), "eventfd");
    const int inner = new_watch(counter, ways[at].bits);
    const int between = ways[at].is_deep ? new_watch(inner, EPOLLIN) : inner;
    const int outer = new_watch(between, EPOLLIN | EPOLLET);
    printf("%s", ways[at].about);
    say("nothing", outer);
    add();
    say("the first", outer);
    add();
    say("more", outer);
    say("the inner one", inner);
    say("after that", outer);
    add();
    say("more", outer);
    take_all();
    say("all are taken", outer);
    add();
    say("and one comes", outer);
    sure(watch(inner, sure(eventfd(1, 0), "eventfd"), EPOLLIN), "epoll_ctl");
    say("a new watch", outer);
    sure(change(inner, EPOLL_CTL_MOD, counter, ways[at].bits), "epoll_ctl");
    say("a changed one", outer);
    if (ways[at].is_deep) printf(", somebody waits: %s", hears(inner, outer, add));
    putchar('\n');
  }
}
/* The outer epoll wants to hear only of changes, and the inner one tells of room in a pipe as long as there is some. */
static void refilled(void) {
  enum { ROUNDS = 3 };
  static const char block[BLOCK];
  sure(pipe2(ends, O_NONBLOCK), "pipe");
  const int inner = new_watch(ends[1], EPOLLOUT), outer = new_watch(inner, EPOLLIN | EPOLLET);
  printf("a pipe");
  say("new", outer);
  sure(write(ends[1], "x", 1), "write");
  say("a byte", outer);
  sure(write(ends[1], block, sizeof block), "write");
  say("more", outer);
  for (int round = 0; round < ROUNDS; round++) {
    if (round != 1) say("the inner one", inner);
    /* Nobody looks while it is full. */
    fill();
    make_room();
    say("room", outer);
  }
  putchar('\n');
}
/* Small messages go through a pipe that is never full, so it has room all along. */
static void messages(void) {
  enum { ROUNDS = 3 };
  static char message[BLOCK];
  static const size_t sizes[] = {1, 100, BLOCK};
  sure(pipe2(ends, O_NONBLOCK), "pipe");
  const int level = new_watch(ends[1], EPOLLOUT), above = new_watch(level, EPOLLIN | EPOLLET);
  const int edge = new_watch(ends[1], EPOLLOUT | EPOLLET), around = new_watch(edge, EPOLLIN | EPOLLET);
  printf("a pipe");
  say("new", above);
  say("new", around);
  say("new", edge);
  for (int round = 0; round < ROUNDS; round++) {
    for (size_t at = 0; at < sizeof sizes / sizeof *sizes; at++) {
      sure(write(ends[1], message, sizes[at]), "write");
      sure(read(ends[0], message, sizes[at]), "read");
    }
    say("above", above);
    say("around", around);
    say("the edge", edge);
  }
  putchar('\n');
}
/* A watch that is changed keeps its place among those that have something to tell. */
static void places(void) {
  enum { ALL = 3 };
  struct epoll_event events[ALL];
  int all[ALL];
  const int inner = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < ALL; at++) {
    all[at] = sure(eventfd(1, 0), "eventfd");
    struct epoll_event event = {.events = EPOLLIN, .data.u32 = at};
    sure(epoll_ctl(inner, EPOLL_CTL_ADD, all[at], &event), "epoll_ctl");
  }
  struct epoll_event other = {.events = EPOLLIN | EPOLLOUT, .data.u32 = ALL};
  sure(epoll_ctl(inner, EPOLL_CTL_MOD, all[0], &other), "epoll_ctl");
  const int count = epoll_wait(inner, events, ALL, 0);
  printf("in this order:");
  for (int at = 0; at < count; at++) printf(" %u", events[at].data.u32);
  putchar('\n');
}
/* A socket can be written to before it is connected, as Linux says it, and it says so once more then. */
static void connects(void) {
  struct sockaddr_in here = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t size = sizeof here;
  const int listener = sure(socket(AF_INET, SOCK_STREAM, 0), "socket");
  sure(bind(listener, (struct sockaddr *)&here, sizeof here), "bind");
  sure(listen(listener, 1), "listen");
  sure(getsockname(listener, (struct sockaddr *)&here, &size), "getsockname");
  const int own = sure(socket(AF_INET, SOCK_STREAM, 0), "socket");
  const int inner = new_watch(own, EPOLLOUT), outer = new_watch(inner, EPOLLIN | EPOLLET);
  printf("a socket");
  say("before", outer);
  sure(connect(own, (struct sockaddr *)&here, sizeof here), "connect");
  say("connected", outer);
  putchar('\n');
}

/* 0 turns the timer off. */
static void rings_in(int ms) {
  const struct itimerspec time = {.it_value = {ms / 1000, ms % 1000 * MS_NS}};
  sure(timerfd_settime(timer, 0, &time, NULL), "timerfd_settime");
}
static void rings_soon(void) { rings_in(SOON_MS); }
static void watch_timer(void) {
  rings_soon();
  sure(watch(watching, timer, EPOLLIN), "epoll_ctl");
}
static void ask_again(void) {
  rings_soon();
  sure(change(watching, EPOLL_CTL_MOD, timer, EPOLLIN), "epoll_ctl");
}
static void watch_around(void) {
  rings_soon();
  sure(watch(watching, new_watch(timer, EPOLLIN), EPOLLIN), "epoll_ctl");
}
/* Who waits for `watching`: itself, `poll`, or an epoll around it. */
static int outer_of(int way) {
  if (way == 0) return watching;
  if (way == 1) return -1;
  return new_watch(watching, EPOLLIN);
}
/*
 * A timer that isn't due yet is no news. Whoever waits already has to go on when it is, although nothing else happens
 * then: the parent, which has the timer, only waits for the child.
 */
static void timers(void) {
  static const char *const waits[] = {"epoll_wait", "poll", "an epoll around it"};
  for (int way = 0; way < 3; way++) {
    watching = sure(epoll_create1(0), "epoll_create1");
    timer = sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create");
    const int outer = outer_of(way);
    printf("%s, a new watch: %s", waits[way], hears(watching, outer, watch_timer));
    rings_in(0);
    printf(", a timer that was off: %s", hears(watching, outer, rings_soon));
    rings_in(LATE_MS);
    printf(", an earlier time: %s", hears(watching, outer, rings_soon));
    rings_in(0);
    sure(change(watching, EPOLL_CTL_MOD, timer, 0), "epoll_ctl");
    printf(", a changed watch: %s", hears(watching, outer, ask_again));
    sure(change(watching, EPOLL_CTL_MOD, timer, EPOLLIN | EPOLLONESHOT), "epoll_ctl");
    rings_soon();
    struct epoll_event event;
    if (epoll_wait(watching, &event, 1, PATIENCE_MS) != 1) printf(" (not told)");
    rings_in(0);
    printf(", one that had told once: %s", hears(watching, outer, ask_again));
    sure(change(watching, EPOLL_CTL_DEL, timer, 0), "epoll_ctl");
    printf(", an epoll with a timer: %s\n", hears(watching, outer, watch_around));
  }
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"by-poll", by_poll}, {"by-outer", by_outer}, {"room", room}, {"some", some}, {"too-many", too_many},
      {"changes", changes}, {"places", places}, {"connects", connects}, {"timers", timers},
      {"refilled", refilled}, {"messages", messages},
  };
  begin();
  return PLAY(scenes, count > 1 ? args[1] : NULL);
}
