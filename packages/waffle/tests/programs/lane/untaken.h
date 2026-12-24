/*
 * What calls do while a signal is due that has a handler in the kernel, and nobody in the program takes it. `begin` says why
 * nobody does. On Linux a signal can't stay so, and there it comes again and again.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sched.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

enum { EVERY_US = 10000, SLEEP_MS = 200, COMPUTE_MS = 100, YIELDS = 1000, MS_NS = 1000000 };

#ifdef __wasi__
enum { HANDLE = 2 };
/* `sigaction` would bring the dispatcher of the C library along. */
__attribute__((import_module("runtime_proc"), import_name("signal"))) extern int32_t proc_signal(int32_t signal, int32_t mode);
static void repeat(void) { kill(getpid(), SIGALRM); }
#else
static void repeat(void) {
  struct itimerval often = {{0, EVERY_US}, {0, EVERY_US}};
  setitimer(ITIMER_REAL, &often, NULL);
}
#endif
static void begin(void);

static int64_t now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / MS_NS;
}
static void say(const char *what, long result) {
  if (result >= 0) printf("%s: %ld\n", what, result);
  else printf("%s: %s\n", what, errno == EINTR ? "EINTR" : strerror(errno));
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  begin();
  repeat();

  int64_t from = now_ms();
  struct timespec time = {0, SLEEP_MS * MS_NS};
  say("sleep", nanosleep(&time, NULL));
  printf("the whole time: %d\n", now_ms() - from >= SLEEP_MS);
  char byte;
  say("read", read(0, &byte, 1));
  for (from = now_ms(); now_ms() - from < COMPUTE_MS;) continue;
  for (int turn = 0; turn < YIELDS; turn++) sched_yield();
  puts("and it goes on");
  return 0;
}
