/* Threads begin while the first one makes the memory larger. Each of them can use the newest page at once. */
#include "common.h"
#include <pthread.h>
#include <string.h>
#include <unistd.h>

enum { PAGE = 65536, MANY = 15, THREADS = 8, MOST_TIMES = 150, WARM = 200000, WARM_BYTES = 256 };
static _Atomic(char *) newest;
static atomic_int ready;
/* The compiler does not know which function this is, so it calls it. */
static void *(*volatile write_all)(void *, int, size_t) = memset;

static void grow(int pages) {
  char *more = sbrk(pages * PAGE);
  if (more == (char *)-1) give_up("sbrk");
  newest = more + (pages - 1) * PAGE;
}
static void *uses_it(void *arg) {
  write_all(newest, 1, PAGE);
  ready++;
  return arg;
}
int main(void) {
  static char warm[WARM_BYTES];
  /* So often that the engine has made its fastest code of it. */
  for (int at = 0; at < WARM; at++) write_all(warm, 0, WARM_BYTES);
  grow(1);
  pthread_t threads[THREADS];
  for (int at = 0; at < THREADS; at++) threads[at] = start(uses_it, NULL);
  /* Two at a time: a thread that begins during the first one waits for the engine's lock until the second has it. */
  for (int at = 0; ready < THREADS && at < MOST_TIMES; at++) {
    grow(MANY);
    grow(1);
    rest(1);
  }
  for (int at = 0; at < THREADS; at++) pthread_join(threads[at], NULL);
  printf("threads that used the newest page: %d\n", ready);
  return 0;
}
