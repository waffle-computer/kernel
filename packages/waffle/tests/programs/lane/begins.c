/* The time that a program has computed begins with it, not with the Worker that waited for it. */
#include <stdio.h>
#include <time.h>

/* It has done nothing yet, and even a busy computer needs less. */
enum { MOST_MS = 1000 };

int main(void) {
  long long ms = (long long)clock() / (CLOCKS_PER_SEC / 1000);
  if (ms < MOST_MS) puts("it has just begun");
  else printf("it has computed for %lld ms\n", ms);
  return 0;
}
