// Waiting for threads to finish exiting. An exit is visible only in /proc: a detached thread has
// no join, and one that is not joined yet may still be running after the last thing it stored.
#include <stdio.h>
#include <time.h>
#include "../fixtures/libc-fixture.h"

// The `Threads:` count of /proc/self/status: the process's threads that have not finished exiting.
static int live_threads(void) {
  FILE *status = fopen("/proc/self/status", "r");
  check(status != NULL, "open /proc/self/status");
  char line[256];
  int threads = -1;
  while (threads < 0 && fgets(line, sizeof line, status)) sscanf(line, "Threads: %d", &threads);
  check(fclose(status) == 0, "close /proc/self/status");
  check(threads > 0, "read the thread count");
  return threads;
}

// Returns once the calling thread is the only one left.
static void await_other_exits(void) {
  const struct timespec pause = {.tv_nsec = 1000000};
  while (live_threads() > 1) check(nanosleep(&pause, NULL) == 0, "nanosleep");
}
