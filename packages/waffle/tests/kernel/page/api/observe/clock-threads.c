/*
 * Threads that hand a reading of CLOCK_MONOTONIC to each other. Usage: clock-threads THREADS TURNS. Each one reads the clock
 * only after it has got the last reading, so its own must not be smaller. Prints how many were, and by how much at most. On a busy
 * computer it ends after some seconds with fewer turns, but never before each thread has got a reading from another one.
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
/* Then the other threads may need this processor, so this one sleeps. */
#define PATIENCE 10000
#define REST_NS 50000
#define LONGEST_NS (5 * NS_PER_S)

static int threads;
static long turns;
static atomic_int here, is_over;
static atomic_long turn;
/* Only the thread whose turn it is uses these. */
static int64_t last, worst, begin;
static long smaller;

static int64_t now(void) {
  struct timespec t;
  if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) {
    perror("clock_gettime");
    exit(1);
  }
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
/* Whether it is this thread's turn. Otherwise the time is over. */
static int comes(long own) {
  for (int tries = 1; atomic_load(&turn) != own; tries++) {
    if (atomic_load(&is_over)) return 0;
    if (tries % PATIENCE == 0) nanosleep(&(struct timespec){0, REST_NS}, NULL);
  }
  return 1;
}
static void *play(void *number) {
  /* Once all are there, several Workers have one. */
  atomic_fetch_add(&here, 1);
  while (atomic_load(&here) < threads) sched_yield();
  for (long own = (long)(intptr_t)number; own < turns; own += threads) {
    if (!comes(own)) break;
    read_clock();
    /* The time to start the threads doesn't count. */
    if (own == 0) begin = last;
    if (own >= threads && last - begin > LONGEST_NS) atomic_store(&is_over, 1);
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
  printf("%ld smaller than the one before, by %lld ns at most\n", smaller, (long long)worst);
  return 0;
}
