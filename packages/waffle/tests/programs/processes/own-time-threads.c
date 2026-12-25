/* Each thread has a clock of its own, and the process counts the time of all. */
#include "common.h"
#include <pthread.h>

enum { WORK_MS = 150, HALF_MS = WORK_MS / 2 };
static long mine;

static long on(clockid_t clock) {
  struct timespec now;
  must(clock_gettime(clock, &now), "clock_gettime");
  return now.tv_sec * 1000 + now.tv_nsec / MS_NS;
}
static long of_thread(void) {
  clockid_t own;
  must(pthread_getcpuclockid(pthread_self(), &own) == 0 ? 0 : -1, "pthread_getcpuclockid");
  return on(own);
}
static void *work(void *none) {
  static volatile unsigned sum;
  while (on(CLOCK_THREAD_CPUTIME_ID) < WORK_MS)
    for (unsigned step = 0; step < 10000; step++) sum += step;
  mine = of_thread();
  return none;
}

int main(void) {
  begin();
  pthread_t other;
  long first = of_thread(), all = on(CLOCK_PROCESS_CPUTIME_ID);
  must(pthread_create(&other, NULL, work, NULL) == 0 ? 0 : -1, "pthread_create");
  pthread_join(other, NULL);
  printf("the thread: %d\n", mine >= WORK_MS);
  printf("not the first one: %d\n", of_thread() - first < HALF_MS);
  printf("the process: %d\n", on(CLOCK_PROCESS_CPUTIME_ID) - all >= WORK_MS - 1);
}
