/*
 * A signal comes while the program allocates memory. No handler can run in the middle of `malloc`, so the program has to go
 * on, and the handler runs a little later. Without that the program would never come out of `malloc` again.
 */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/time.h>

enum { SIGNALS = 300, BLOCKS = 512, MOST_BYTES = 40000 };
static volatile sig_atomic_t heard;
static void hear(int signal) { heard++; }

int main(void) {
  static char *blocks[BLOCKS];
  signal(SIGALRM, hear);
  struct itimerval often = {{0, 1000}, {0, 1000}};
  setitimer(ITIMER_REAL, &often, NULL);
  int lost = 0;
  for (unsigned number = 1; heard < SIGNALS; number = number * 1103515245 + 12345) {
    char **block = &blocks[(number >> 16) % BLOCKS];
    free(*block);
    if ((*block = malloc(number % MOST_BYTES + 1)) == NULL) lost++;
  }
  printf("heard all, not allocated: %d\n", lost);
  return 0;
}
