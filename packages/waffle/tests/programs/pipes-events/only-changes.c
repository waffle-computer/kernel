/* Who wants to hear only of changes, with EPOLLET, and what a signalfd, a timer, an eventfd and a pipe tell them. */
#include "common.h"
#include <pthread.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

enum { EVERY_MS = 20, SOME_TIMES_MS = 5 * EVERY_MS / 2 };
static const uint64_t THIRTY_TWO_BITS = 1ull << 32;

static int new_watch(int fd, int bits) {
  const int events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = bits, .data.fd = fd};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, fd, &event), "epoll_ctl");
  return events;
}
static int news_within(int events, int ms) {
  struct epoll_event event;
  return epoll_wait(events, &event, 1, ms);
}
/* How many events there are now, and when they are asked for again. */
static void say(const char *what, int events) {
  const int first = news_within(events, 0);
  printf("%s: %d %d\n", what, first, news_within(events, 0));
}

static void take_signal(int fd) {
  struct signalfd_siginfo info;
  sure(read(fd, &info, sizeof info), "read");
}
static void signals(void) {
  const sigset_t set = set_of(SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  const int fd = sure(signalfd(-1, &set, 0), "signalfd");
  const int events = new_watch(fd, EPOLLIN | EPOLLET);
  say("nothing", events);
  kill(getpid(), SIGUSR1);
  say("a signal", events);
  kill(getpid(), SIGUSR1);
  say("the same while it waits", events);
  pthread_kill(pthread_self(), SIGUSR1);
  say("one for the thread", events);
  take_signal(fd);
  say("one is taken", events);
  take_signal(fd);
  say("both are taken", events);
  kill(getpid(), SIGUSR1);
  say("the next one", events);
  sure(signalfd(fd, &set, 0), "signalfd");
  say("the mask is set again", events);
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  sure(epoll_ctl(events, EPOLL_CTL_MOD, fd, &event), "epoll_ctl");
  say("the watch is changed", events);
  take_signal(fd);
  const pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    rest(AT_REST_MS);
    _exit(send_to(parent, SIGUSR1) != 0);
  }
  printf("one that comes later: %d\n", news_within(events, PATIENCE_MS));
  news_of(child);
  take_signal(fd);
  const int outer = new_watch(new_watch(fd, EPOLLIN), EPOLLIN | EPOLLET);
  say("with an epoll between", outer);
  kill(getpid(), SIGUSR1);
  say("a signal", outer);
}

static void set(int fd, int first_ms, int every_ms) {
  const struct itimerspec time = {.it_value = {0, first_ms * MS_NS}, .it_interval = {0, every_ms * MS_NS}};
  sure(timerfd_settime(fd, 0, &time, NULL), "timerfd_settime");
}
static int new_timer(void) { return sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create"); }
static uint64_t count_of(int fd) {
  uint64_t count;
  sure(read(fd, &count, sizeof count), "read");
  return count;
}
static void look_at(int fd) {
  struct itimerspec left;
  sure(timerfd_gettime(fd, &left), "timerfd_gettime");
}
/* It comes many times before somebody reads it. */
static void timers(void) {
  const int fd = new_timer(), events = new_watch(fd, EPOLLIN | EPOLLET);
  say("it is off", events);
  set(fd, EVERY_MS, EVERY_MS);
  printf("its time comes: %d\n", news_within(events, PATIENCE_MS));
  rest(SOME_TIMES_MS);
  say("it comes again", events);
  printf("more than once: %d\n", count_of(fd) > 1);
  printf("after a read: %d\n", news_within(events, PATIENCE_MS));
  rest(SOME_TIMES_MS);
  say("later", events);
  look_at(fd);
  printf("after a look: %d\n", news_within(events, PATIENCE_MS));
  rest(SOME_TIMES_MS);
  say("later", events);
  set(fd, 1, 0);
  printf("only once: %d\n", news_within(events, PATIENCE_MS));
  look_at(fd);
  say("later", events);
  /* Another file in the same epoll has news all the time. */
  const int inner = new_watch(fd, EPOLLIN), counter = sure(eventfd(1, 0), "eventfd");
  struct epoll_event event = {.events = EPOLLIN};
  sure(epoll_ctl(inner, EPOLL_CTL_ADD, counter, &event), "epoll_ctl");
  const int outer = new_watch(inner, EPOLLIN | EPOLLET);
  say("an epoll around both", outer);
  set(fd, 0, EVERY_MS);
  say("it is off again", outer);
}

/* One has heard of the timer and sleeps when another one reads it, or looks at it. */
static void read_elsewhere(void) {
  enum { WAYS = 3 };
  static const char *const about[WAYS] = {"it is read", "somebody looks", "it is read, with an epoll between"};
  int timer[WAYS], up[WAYS][2];
  pid_t child[WAYS];
  for (int way = 0; way < WAYS; way++) {
    timer[way] = new_timer();
    const int is_between = way == 2;
    const int inner = is_between ? new_watch(timer[way], EPOLLIN) : timer[way];
    const int events = new_watch(inner, EPOLLIN | EPOLLET);
    sure(pipe(up[way]), "pipe");
    set(timer[way], EVERY_MS, EVERY_MS);
    child[way] = checked(fork());
    if (child[way] != 0) continue;
    news_within(events, -1);
    tell(up[way][1], 'f');
    const int is_told = news_within(events, -1) == 1;
    tell(up[way][1], 'n');
    _exit(!is_told);
  }
  for (int way = 0; way < WAYS; way++) {
    hear(up[way][0]);
    rest(AT_REST_MS);
    if (way == 1) look_at(timer[way]);
    else count_of(timer[way]);
  }
  for (int way = 0; way < WAYS; way++) {
    const char *end = news_when_woken(child[way], up[way][0]);
    printf("%s: %s\n", about[way], end);
  }
}

/* So many times that 32 bits don't hold them. */
static void many_times(void) {
  enum { AGO_S = 10 };
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  const struct itimerspec time = {.it_value = {now.tv_sec - AGO_S, 0}, .it_interval = {0, 1}};
  const int fd = sure(timerfd_create(CLOCK_REALTIME, 0), "timerfd_create");
  for (int is_polled = 0; is_polled < 2; is_polled++) {
    sure(timerfd_settime(fd, TFD_TIMER_ABSTIME, &time, NULL), "timerfd_settime");
    if (is_polled) comes(fd, PATIENCE_MS);
    printf("%s: %d\n", is_polled ? "after a poll" : "a read alone", count_of(fd) > THIRTY_TWO_BITS);
  }
}

static void numbers(void) {
  const uint64_t zero = 0, one = 1;
  const int fd = sure(eventfd(0, 0), "eventfd");
  const int reads = new_watch(fd, EPOLLIN | EPOLLET), writes = new_watch(fd, EPOLLOUT | EPOLLET);
  say("there is room", writes);
  sure(write(fd, &zero, sizeof zero), "write");
  say("0 into nothing", reads);
  sure(write(fd, &one, sizeof one), "write");
  say("1", reads);
  sure(write(fd, &zero, sizeof zero), "write");
  say("and 0", reads);
  say("whoever wants to write", writes);
  count_of(fd);
  say("it is taken", writes);
  say("whoever wants to read", reads);
}

/* Bytes are left when the last writer goes, and somebody opens it for writing again. */
static void hears_of_writers(const char *what, int fd, int writer, const char *path) {
  const int events = new_watch(fd, EPOLLIN | EPOLLET);
  printf("%s\n", what);
  tell(writer, 'x');
  say("a byte", events);
  close(writer);
  say("the last writer goes", events);
  writer = sure(open(path, O_WRONLY), path);
  say("a new one comes", events);
  const int second = sure(open(path, O_WRONLY), path);
  say("and a second one", events);
  hear(fd);
  close(second);
  close(writer);
  say("all is read, and they go", events);
  writer = sure(open(path, O_WRONLY), path);
  say("one comes, and there is nothing", events);
  close(writer);
  say("it goes", events);
}
static void writers(void) {
  static const char FIFO[] = "a-fifo";
  int ends[2];
  char name[32];
  sure(pipe(ends), "pipe");
  snprintf(name, sizeof name, "/proc/self/fd/%d", ends[0]);
  hears_of_writers("a pipe", ends[0], ends[1], name);
  sure(mkfifo(FIFO, 0600), "mkfifo");
  const int fd = sure(open(FIFO, O_RDONLY | O_NONBLOCK), "open");
  hears_of_writers("a FIFO", fd, sure(open(FIFO, O_WRONLY), "open"), FIFO);
  unlink(FIFO);
}

static const char *refused(int fd, int flags, const struct itimerspec *time) {
  return timerfd_settime(fd, flags, time, NULL) < 0 ? error_name(errno) : "taken";
}
static void refusals(void) {
  enum { NOT_OPEN = 99, UNKNOWN = 64 };
  const struct itimerspec good = {.it_value = {1, 0}}, bad = {.it_value = {0, 1000 * MS_NS}};
  printf("not open: %s\n", refused(NOT_OPEN, 0, &good));
  printf("an unknown flag: %s\n", refused(NOT_OPEN, UNKNOWN, &good));
  printf("a time that is none: %s\n", refused(NOT_OPEN, 0, &bad));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"signals", signals}, {"timers", timers}, {"read-elsewhere", read_elsewhere},
      {"many-times", many_times}, {"numbers", numbers}, {"refusals", refusals},
      {"writers", writers},
  };
  begin();
  return PLAY(scenes, count > 1 ? args[1] : NULL);
}
