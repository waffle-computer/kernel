/*
 * A thread gets a signal from another one, and its handler calls `raise`. The C library has one lock for each thread that
 * both calls take, so the handler often has to wait for whoever sent its signal.
 */
#include "common.h"
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>

enum { TIMES = 30000 };
static atomic_int outside, inside;
static sem_t never;

static void on_inner(int signal) { inside++; }
static void on_outer(int signal) {
  raise(SIGUSR2);
  outside++;
}
static void *waits(void *arg) {
  while (sem_wait(&never) != 0) continue;
  return arg;
}
/* Waits without a call that sleeps, so the next signal comes as soon as it can. */
static int comes_to(int wanted) {
  for (int64_t end = now_ms() + PATIENCE_MS; outside < wanted;)
    if (now_ms() > end) return 0;
  return 1;
}

int main(void) {
  begin();
  sem_init(&never, 0, 0);
  signal(SIGUSR1, on_outer);
  signal(SIGUSR2, on_inner);
  pthread_t thread = start(waits, NULL);
  int times = 0;
  while (times < TIMES && pthread_kill(thread, SIGUSR1) == 0 && comes_to(times + 1)) times++;
  printf("%d signals, and %d of the handlers' own\n", times, (int)inside);
  fflush(stdout);
  _exit(times != TIMES);
}
