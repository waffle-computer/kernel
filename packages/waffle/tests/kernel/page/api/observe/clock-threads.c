/*
 * Threads that hand a reading of CLOCK_MONOTONIC to each other. Usage: clock-threads THREADS TURNS. Each one reads the clock
 * only after it has got the last reading, so its own must not be smaller. Prints how many were, and by how much at most.
 */
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#define MOST_THREADS 8
#define NS_PER_S 1000000000LL
/* Then the other threads may need this processor. */
#define PATIENCE 10000

static int threads;
static long turns;
static atomic_int here;
static atomic_long turn;
/* Only the thread whose turn it is uses these. */
static int64_t last, worst;
static long smaller;

static int64_t now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * NS_PER_S + t.tv_nsec;
}
static void read_clock(void) {
  int64_t read = now();
  if (read < last) {
    smaller++;
    if (last - read > worst) worst = last - read;
  }
  last = read;
}
static void *play(void *number) {
  /* Once all are there, several Workers have one. */
  atomic_fetch_add(&here, 1);
  while (atomic_load(&here) < threads) sched_yield();
  for (long own = (long)(intptr_t)number; own < turns; own += threads) {
    for (int tries = 1; atomic_load(&turn) != own; tries++)
      if (tries % PATIENCE == 0) sched_yield();
    read_clock();
    atomic_store(&turn, own + 1);
  }
  return NULL;
}
int main(int count, char **arguments) {
  pthread_t all[MOST_THREADS];
  if (count != 3) return 2;
  threads = atoi(arguments[1]);
  turns = atol(arguments[2]);
  if (threads > MOST_THREADS) return 2;
  for (intptr_t i = 0; i < threads; i++)
    if (pthread_create(&all[i], NULL, play, (void *)i) != 0) return 1;
  for (int i = 0; i < threads; i++) pthread_join(all[i], NULL);
  printf("%ld readings, %ld smaller than the one before, by %lld ns at most\n", turn, smaller, (long long)worst);
  return 0;
}
