/* What the programs of this folder have in common. Each names <pthread.h> and <signal.h> itself: the build looks there. */
#include "../processes/common.h"
#include "../kernel-fork-call.h"
#include <pthread.h>
#include <stdatomic.h>

enum { RIGHT = 3 };
static inline pid_t child_of(int (*child)(void *), void *argument) { return checked(fork_call(child, argument)); }
/* Several threads may ask at once. */
static inline int is_right(pid_t child) {
  int status = 0;
  while (waitpid(child, &status, 0) < 0)
    if (errno != EINTR) return 0;
  return WIFEXITED(status) && WEXITSTATUS(status) == RIGHT;
}
static inline pthread_t start(void *(*work)(void *), void *argument) {
  pthread_t thread;
  errno = pthread_create(&thread, NULL, work, argument);
  if (errno != 0) give_up("pthread_create");
  return thread;
}

/* Counts twice in each turn, and never asks the kernel for anything. */
static volatile unsigned first_count, second_count;
static atomic_int computes;
static void *compute(void *unused) {
  (void)unused;
  for (computes = 1;;) {
    first_count++;
    second_count++;
  }
}
/* Waits until it has counted on. */
static inline int goes_on(void) {
  unsigned seen = first_count;
  for (long long end = now_ms() + PATIENCE_MS; first_count == seen && now_ms() < end;) rest(1);
  return first_count != seen;
}
static inline void begin_to_compute(void) {
  start(compute, NULL);
  if (!goes_on() || !computes) give_up("the thread that computes");
}
