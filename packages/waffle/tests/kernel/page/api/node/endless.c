// Computes for good, and says so. Another thread says it, once it has seen that the first one computes: that one can't say it itself,
// because it could still be in that call when the runtime ends it, and would end there like any other program.
#include <pthread.h>
#include <stdio.h>

static volatile unsigned turns;

static void *says(void *unused) {
  (void)unused;
  while (!turns);
  puts("computes");
  fflush(stdout);
  return NULL;
}
int main(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, says, NULL)) return puts("no thread"), 1;
  for (;;) turns++;
}
