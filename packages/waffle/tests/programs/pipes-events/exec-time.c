/* A second thread starts a new program. That one goes on with the time of this thread, and not with the first one's. */
#include "common.h"
#include <pthread.h>
#include <time.h>
#ifdef __wasi__
#include <wasi/api.h>
#endif

enum { MINE_MS = 100, FIRST_MS = 600 };
static const char *self;

static long used_ms(int is_thread) {
#ifdef __wasi__
  /* `clock_gettime` of this C library tells the time that has passed. */
  __wasi_timestamp_t now = 0;
  if (__wasi_clock_time_get(is_thread ? __WASI_CLOCKID_THREAD_CPUTIME_ID : __WASI_CLOCKID_PROCESS_CPUTIME_ID, 1, &now) != 0)
    give_up("clock_time_get");
  return (long)(now / MS_NS);
#else
  struct timespec now;
  sure(clock_gettime(is_thread ? CLOCK_THREAD_CPUTIME_ID : CLOCK_PROCESS_CPUTIME_ID, &now), "clock_gettime");
  return now.tv_sec * 1000 + now.tv_nsec / MS_NS;
#endif
}
static void work(int ms) {
  while (used_ms(1) < ms) {}
}
static void *start_anew(void *none) {
  work(MINE_MS);
  execl(self, self, "after", NULL);
  give_up("exec");
  return NULL;
}
static void after(void) {
  const long mine = used_ms(1), all = used_ms(0);
  printf("the time of the thread is there: %d, and none of the first one: %d\n", mine >= MINE_MS, mine < FIRST_MS);
  printf("the process has both: %d\n", all >= MINE_MS + FIRST_MS);
}

int main(int count, char **args) {
  pthread_t thread;
  begin();
  if (count > 1) return after(), 0;
  self = path_of(args[0]);
  work(FIRST_MS);
  errno = pthread_create(&thread, NULL, start_anew, NULL);
  if (errno != 0) give_up("pthread_create");
  pthread_join(thread, NULL);
  return 1;
}
