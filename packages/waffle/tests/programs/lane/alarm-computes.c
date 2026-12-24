/* An alarm reaches a program that computes and makes no call meanwhile. */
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
static void set(int ms) {
  struct itimerval timer = {{0, 0}, {0, ms * 1000}};
  setitimer(ITIMER_REAL, &timer, NULL);
}
static long now(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1000 + time.tv_nsec / 1000000;
}
static void compute(void) {
  for (long end = now() + LONG_MS; !rang && now() < end;) {}
}
static void show(const char *what) {
  compute();
  printf("%s: rang %d\n", what, (int)rang);
  rang = 0;
}

int main(int count, char **args) {
  setvbuf(stdout, NULL, _IONBF, 0);
  signal(SIGALRM, ring);
  if (count == 1) {
    set(SOON_MS);
    show("with a handler");
    set(2 * SOON_MS);
    execlp(args[0], args[0], "next", NULL);
    return 1;
  }
  show("in the next program");
  signal(SIGALRM, SIG_DFL);
  set(SOON_MS);
  compute();
  printf("without a handler: it goes on\n");
  return 0;
}
