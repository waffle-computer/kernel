/*
 * Calls with a mask and a time limit, while a signal is due that the dispatcher leaves for later. They end in time, without
 * the signal. On Linux it is blocked.
 */
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <time.h>
#include <unistd.h>

enum { LIMIT_MS = 200, MS_NS = 1000000 };

#ifdef __wasi__
enum { HANDLE = 2 };
/* `sigaction` would bring the dispatcher of the C library along. */
__attribute__((import_module("runtime_proc"), import_name("signal"))) extern int32_t proc_signal(int32_t signal, int32_t mode);
__attribute__((export_name("__waffle_signal_dispatch"))) int32_t leaves(void) { return 0; }
static void begin(void) { proc_signal(SIGALRM, HANDLE); }
#else
static void begin(void) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGALRM);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
#endif

static int64_t now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / MS_NS;
}
static void say(const char *what, int limit, int64_t from, int result) {
  const char *when = now_ms() - from >= limit ? "not early" : "early";
  if (result >= 0) printf("%s with %d ms: %d, %s\n", what, limit, result, when);
  else printf("%s with %d ms: %s, %s\n", what, limit, strerror(errno), when);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  int ends[2];
  if (pipe(ends) != 0) return 1;
  int all = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN}, got;
  if (all < 0 || epoll_ctl(all, EPOLL_CTL_ADD, ends[0], &event) != 0) return 1;
  begin();
  sigset_t mask;
  sigprocmask(SIG_BLOCK, NULL, &mask);
  kill(getpid(), SIGALRM);

  struct pollfd one = {ends[0], POLLIN, 0};
  const int limits[] = {0, LIMIT_MS};
  for (int i = 0; i < 2; i++) {
    struct timespec limit = {0, (long)limits[i] * MS_NS};
    int64_t from = now_ms();
    say("ppoll", limits[i], from, ppoll(&one, 1, &limit, &mask));
    from = now_ms();
    say("epoll_pwait", limits[i], from, epoll_pwait(all, &got, 1, limits[i], &mask));
  }
  if (write(ends[1], "x", 1) != 1) return 1;
  struct timespec limit = {0, LIMIT_MS * MS_NS};
  printf("something to read: %d %d\n", ppoll(&one, 1, &limit, &mask), epoll_pwait(all, &got, 1, LIMIT_MS, &mask));
  return 0;
}
