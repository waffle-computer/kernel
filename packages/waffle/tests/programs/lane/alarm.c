/* An alarm ends a wait, also in the next program after `exec`. */
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

enum { SOON_MS = 200, LONG_MS = 3000 };
static volatile sig_atomic_t rang;

static void ring(int number) {
  (void)number;
  rang++;
}
static void set(int ms, int every) {
  struct itimerval timer = {{0, every * 1000}, {0, ms * 1000}};
  setitimer(ITIMER_REAL, &timer, NULL);
}
static long now(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1000 + time.tv_nsec / 1000000;
}
static int sleeps(void) {
  struct timespec time = {LONG_MS / 1000, 0};
  return nanosleep(&time, NULL);
}
static int polls(void) { return poll(NULL, 0, LONG_MS); }

static void wait_in(const char *what, int (*waits)(void)) {
  long from = now();
  int is_cut = waits() == -1 && errno == EINTR;
  int is_early = now() - from < LONG_MS - SOON_MS;
  printf("%s: %s, %s, rang %d\n", what, is_cut ? "cut short" : "not cut short", is_early ? "early" : "late", (int)rang);
  rang = 0;
}

int main(int count, char **args) {
  setvbuf(stdout, NULL, _IONBF, 0);
  signal(SIGALRM, ring);
  if (count > 1) {
    wait_in("in the next program", sleeps);
    return 0;
  }
  set(SOON_MS, 0);
  wait_in("nanosleep", sleeps);
  set(SOON_MS, 0);
  wait_in("poll", polls);
  set(SOON_MS, SOON_MS);
  for (int i = 0; i < 3; i++) wait_in("again", sleeps);
  set(2 * SOON_MS, 0);
  execlp(args[0], args[0], "next", NULL);
  return 1;
}
