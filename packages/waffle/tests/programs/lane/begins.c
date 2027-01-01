/* The time that a program has computed begins with it, not with the Worker that waited for it. */
#include <stdio.h>
#include <time.h>

/* It has done nothing yet, and even a busy computer needs less. */
enum { MOST_MS = 1000 };

static long long computed_ms(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &now)) return -1;
  return now.tv_sec * 1000LL + now.tv_nsec / 1000000;
}

int main(void) {
  long long ms = computed_ms();
  if (ms >= 0 && ms < MOST_MS) puts("it has just begun");
  else printf("it has computed for %lld ms\n", ms);
  return 0;
}
