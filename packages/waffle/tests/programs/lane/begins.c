/* The time that a program has computed begins with it, not with the Worker that waited for it. */
#include <stdio.h>
#include <time.h>
#ifdef __wasi__
#include <wasi/api.h>
#endif

/* It has done nothing yet, and even a busy computer needs less. */
enum { MOST_MS = 1000 };

/* `clock` would not do: in our C library it counts from the start of the program by the ordinary clock. */
static long long computed_ms(void) {
#ifdef __wasi__
  __wasi_timestamp_t ns = 0;
  if (__wasi_clock_time_get(__WASI_CLOCKID_PROCESS_CPUTIME_ID, 1, &ns)) return -1;
  return (long long)(ns / 1000000);
#else
  struct timespec now;
  if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &now)) return -1;
  return now.tv_sec * 1000LL + now.tv_nsec / 1000000;
#endif
}

int main(void) {
  long long ms = computed_ms();
  if (ms >= 0 && ms < MOST_MS) puts("it has just begun");
  else printf("it has computed for %lld ms\n", ms);
  return 0;
}
