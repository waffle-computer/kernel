/* An alarm rings whatever its program does: while it waits, while it computes, and again and again. */
#include "other-half.h"
#include <sys/time.h>

#define SOON 30
/* Nothing else ends the waits of this program. */
#define TOO_LONG 5000

static void ring_in(int ms, int every) {
  struct itimerval times = {.it_value = {ms / 1000, ms % 1000 * 1000}, .it_interval = {every / 1000, every % 1000 * 1000}};
  handled = 0;
  setitimer(ITIMER_REAL, &times, NULL);
}
static double now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1e3 + now.tv_nsec / 1e6;
}
static void compute(int until) {
  for (double end = now_ms() + TOO_LONG; handled < until && now_ms() < end;) {}
}
/* What nobody handles ends the program. An alarm stays when the process goes on with another program. */
static int nobody_handles(const char *what) {
  if (!strcmp(what, "is another one")) return poll(NULL, 0, TOO_LONG) + 4;
  signal(SIGALRM, SIG_DFL);
  ring_in(SOON, 0);
  if (!strcmp(what, "goes on")) return execlp(self, self, "alone", "is another one", NULL) + 6;
  if (!strcmp(what, "waits")) poll(NULL, 0, TOO_LONG);
  else compute(1);
  return 3;
}

int main(int count_, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count_ == 3) return nobody_handles(arguments[2]);
  handle(SIGALRM, count, 0);
  ring_in(SOON, 0);
  say("poll", poll(NULL, 0, TOO_LONG));
  int ends[2];
  char word;
  if (pipe(ends)) return 1;
  ring_in(SOON, 0);
  say("read", read(ends[0], &word, 1));
  ring_in(SOON, 0);
  compute(1);
  printf("while it computes: %d\n", (int)handled);
  ring_in(SOON, SOON);
  compute(3);
  printf("again and again: %d\n", handled >= 3);
  ring_in(0, 0);
  ended(start("alone", "waits"));
  ended(start("alone", "computes"));
  ended(start("alone", "goes on"));
  return 0;
}
