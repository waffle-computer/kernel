// Wait until another thread of this process sleeps in a call. Include it after `CHECK` is defined.
// Asleep does not prove that the call holds its descriptor: a thread also sleeps during a short
// request to the filesystem kernel before that. So never close the descriptor on this alone.
#pragma once
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define SLEEP_TIMEOUT_S 60

static char task_state(int tid) {
  char path[64], line[512];
  snprintf(path, sizeof path, "/proc/self/task/%d/stat", tid);
  FILE *file = fopen(path, "r");
  CHECK(file != NULL);
  CHECK(fgets(line, sizeof line, file) != NULL);
  CHECK(fclose(file) == 0);
  char *end = strrchr(line, ')');
  CHECK(end && end[1] == ' ' && end[2]);
  return end[2];
}

// The thread stores its id in `started` right before the call; the system reports when it sleeps.
static void wait_until_asleep(atomic_int *started) {
  int tid;
  while (!(tid = atomic_load(started))) sched_yield();
  time_t deadline = time(NULL) + SLEEP_TIMEOUT_S;
  while (task_state(tid) != 'S') {
    CHECK(time(NULL) < deadline);
    sched_yield();
  }
}
