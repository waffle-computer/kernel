/*
 * A program whose threads add to one number. With an argument it waits for the end of its input before it has any, and none of
 * them begins to count before all are there, so that several Workers have one.
 */
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>

#define THREADS 4
#define TIMES 1000

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static long sum;
static atomic_int here;

static void *add(void *meets) {
  atomic_fetch_add(&here, 1);
  while (meets && atomic_load(&here) < THREADS) sched_yield();
  for (int i = 0; i < TIMES; i++) {
    pthread_mutex_lock(&lock);
    sum++;
    pthread_mutex_unlock(&lock);
  }
  return NULL;
}
int main(int count, char **arguments) {
  void *meets = count > 1 ? arguments : NULL;
  while (meets && getchar() != EOF) continue;
  pthread_t threads[THREADS];
  for (int i = 0; i < THREADS; i++)
    if (pthread_create(&threads[i], NULL, add, meets) != 0) return 1;
  for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
  printf("%ld\n", sum);
  return 0;
}
