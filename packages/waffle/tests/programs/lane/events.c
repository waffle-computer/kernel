/* Waiting for many things at once, and for time and signals. */
#include "other-half.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

/* A list of so many events is larger than 128 KiB. */
#define MANY 20000
#define PATIENCE_MS 5000
static struct epoll_event events[MANY];

static int later(int fd) {
  uint64_t one = 1;
  rest(A_WHILE);
  return write(fd, &one, sizeof one) != sizeof one;
}
static void add(int epoll, int fd, uint32_t bits, uint64_t data) {
  struct epoll_event event = {.events = bits, .data.u64 = data};
  if (epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event)) say("epoll_ctl", -1);
}
static void epolls(void) {
  uint64_t value = 0;
  int epoll = epoll_create1(EPOLL_CLOEXEC), event = eventfd(0, 0), other = eventfd(5, EFD_NONBLOCK);
  add(epoll, event, EPOLLIN, 0xfedcba9876543210ULL);
  say("epoll_wait, no time", epoll_wait(epoll, events, MANY, 0));
  say("epoll_wait, some time", epoll_wait(epoll, events, MANY, 20));
  say("epoll_wait for none", epoll_wait(epoll, events, 0, 0));
  pid_t child = start_with("later", event);
  say("epoll_wait", epoll_wait(epoll, events, MANY, -1));
  printf("%x %llx\n", events[0].events, (unsigned long long)events[0].data.u64);
  ended(child);
  add(epoll, other, EPOLLIN | EPOLLOUT, 7);
  say("two", epoll_wait(epoll, events, MANY, -1));
  say("read", read(event, &value, sizeof value));
  printf("value %d\n", (int)value);
  say("read the other", read(other, &value, sizeof value));
  printf("value %d\n", (int)value);
  say("read it again", read(other, &value, sizeof value));
  say("add one twice", epoll_ctl(epoll, EPOLL_CTL_ADD, other, events));
  say("remove it", epoll_ctl(epoll, EPOLL_CTL_DEL, other, NULL));
  say("remove it twice", epoll_ctl(epoll, EPOLL_CTL_DEL, other, NULL));
  close(epoll), close(event), close(other);
}
/* The other half watches a timer that isn't due yet for an epoll that this one waits for already. It stays until this one has its
   event, because the end of a child also wakes whoever waits. It gives up before the page ends Workers that rest, because that can
   wake this one too. */
static int watch_later(const char *word) {
  struct itimerspec soon = {.it_value = {0, 30000000}};
  struct pollfd seen = {.events = POLLIN};
  int epoll, timer;
  if (sscanf(word, "%d %d %d", &epoll, &timer, &seen.fd) != 3) return 2;
  rest(A_WHILE);
  if (timerfd_settime(timer, 0, &soon, NULL)) return 1;
  add(epoll, timer, EPOLLIN, 9);
  return poll(&seen, 1, PATIENCE_MS) == 1 ? 0 : 3;
}
static void timer_of_other(void) {
  char word[48];
  uint64_t one = 1;
  int epoll = epoll_create1(0), timer = timerfd_create(CLOCK_MONOTONIC, 0), seen = eventfd(0, 0);
  snprintf(word, sizeof word, "%d %d %d", epoll, timer, seen);
  pid_t child = start("watch", word);
  say("epoll_wait for its timer", epoll_wait(epoll, events, MANY, -1));
  printf("%x %d\n", events[0].events, (int)events[0].data.u64);
  say("tell it", write(seen, &one, sizeof one));
  ended(child);
  close(epoll), close(timer), close(seen);
}
static void timers(void) {
  struct itimerspec soon = {.it_value = {0, 30000000}, .it_interval = {5, 0}}, old;
  uint64_t rounds = 0;
  int fd = timerfd_create(CLOCK_MONOTONIC, 0);
  say("timerfd_settime", timerfd_settime(fd, 0, &soon, NULL));
  say("read", read(fd, &rounds, sizeof rounds));
  printf("rounds %d\n", (int)rounds);
  say("timerfd_gettime", timerfd_gettime(fd, &old));
  printf("every %d s, next in less: %d\n", (int)old.it_interval.tv_sec, old.it_value.tv_sec < 5);
  memset(&soon, 0, sizeof soon);
  say("off", timerfd_settime(fd, 0, &soon, &old));
  printf("it was every %d s\n", (int)old.it_interval.tv_sec);
  soon.it_value.tv_nsec = 2000000000;
  say("no such time", timerfd_settime(fd, 0, &soon, NULL));
  close(fd);
}
static void signals(void) {
  sigset_t set, none;
  siginfo_t info;
  struct signalfd_siginfo got;
  sigemptyset(&none);
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  pid_t child = signal_soon(SIGUSR1);
  printf("sigwaitinfo: %d\n", sigwaitinfo(&set, &info) == SIGUSR1);
  printf("signal %d\n", info.si_signo == SIGUSR1);
  ended(child);
  struct timespec limit = {0, 20000000};
  say("sigtimedwait", sigtimedwait(&set, NULL, &limit));
  int fd = signalfd(-1, &set, 0);
  child = signal_soon(SIGUSR1);
  say("read", read(fd, &got, sizeof got));
  printf("signal %d\n", got.ssi_signo == SIGUSR1);
  ended(child);
  handled = 0;
  handle(SIGUSR1, count, SA_RESTART);
  child = signal_soon(SIGUSR1);
  struct pollfd one = {fd, POLLOUT, 0};
  say("ppoll", ppoll(&one, 1, NULL, &none));
  printf("handled %d\n", (int)handled);
  ended(child);
  int epoll = epoll_create1(0);
  handled = 0;
  child = signal_soon(SIGUSR1);
  say("epoll_pwait", epoll_pwait(epoll, events, MANY, -1, &none));
  printf("handled %d\n", (int)handled);
  ended(child);
  close(fd), close(epoll);
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3 && !strcmp(arguments[1], "later")) return later(atoi(arguments[2]));
  if (count == 3 && !strcmp(arguments[1], "watch")) return watch_later(arguments[2]);
  if (count == 3) return send_signal(arguments[1], arguments[2]);
  epolls();
  timers();
  timer_of_other();
  signals();
  return 0;
}
