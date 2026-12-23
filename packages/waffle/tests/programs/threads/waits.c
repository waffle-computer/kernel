/* Waits on a word of memory, of 32 and of 64 bits: the answers, the times, and who is woken. */
#include "common.h"
#include "futex.h"
#include <pthread.h>
#include <signal.h>

enum { SLEEPERS = 4 };
static const int64_t MS = 1000000;

static void answers(void) {
  printf("32 bits: %s, ", ANSWERS[wait_32(&narrow, 1, FOREVER)]);
  printf("no time: %s, ", ANSWERS[wait_32(&narrow, 0, 0)]);
  int64_t before = now_ms();
  printf("20 ms: %s, ", ANSWERS[wait_32(&narrow, 0, 20 * MS)]);
  printf("not before: %d, nobody to wake: %d\n", now_ms() - before >= 19, wake(&narrow, INT_MAX));
  printf("64 bits: %s, ", ANSWERS[wait_64(&wide, 1, FOREVER)]);
  /* Only the upper half differs. */
  printf("%s, ", ANSWERS[wait_64(&wide, 1LL << 32, FOREVER)]);
  printf("no time: %s, ", ANSWERS[wait_64(&wide, 0, 0)]);
  before = now_ms();
  printf("20 ms: %s, ", ANSWERS[wait_64(&wide, 0, 20 * MS)]);
  printf("not before: %d, nobody to wake: %d\n", now_ms() - before >= 19, wake(&wide, INT_MAX));
}
static void long_times(void) {
  const int64_t times[] = {FOREVER, INT64_MAX, 100LL * 365 * 24 * 3600 * 1000 * MS};
  for (int is_wide = 0; is_wide < 2; is_wide++) {
    int right = 0;
    for (size_t at = 0; at < sizeof times / sizeof *times; at++) {
      struct sleeper sleeper = {.is_wide = is_wide, .ns = times[at]};
      begin_sleep(&sleeper);
      rest(AT_REST_MS);
      int is_early = sleeper.is_over;
      int count = wake_one(&sleeper);
      pthread_join(sleeper.thread, NULL);
      right += !is_early && count == 1 && sleeper.answer == WOKEN;
    }
    printf("%d bits: %d of 3 sleep until somebody wakes them\n", is_wide ? 64 : 32, right);
  }
}
/* The bytes are the queue, however wide the wait is. */
static void *sleeps_narrow(void *arg) {
  struct sleeper *self = arg;
  self->begins = 1;
  self->answer = wait_32((_Atomic int32_t *)&wide, 0, FOREVER);
  self->is_over = 1;
  return NULL;
}
static int ended(struct sleeper *all) {
  int count = 0;
  for (int at = 0; at < SLEEPERS; at++) count += all[at].is_over;
  return count;
}
static void one_queue(void) {
  static struct sleeper all[SLEEPERS];
  for (int at = 0; at < SLEEPERS; at++) {
    all[at].is_wide = 1;
    all[at].ns = FOREVER;
    all[at].thread = start(at % 2 ? sleeps_narrow : sleeps, &all[at]);
    until(&all[at].begins, 1);
  }
  rest(AT_REST_MS);
  int count = wake_one(&all[0]), waited = 0;
  while (ended(all) < 1 && waited++ < PATIENCE_MS) rest(1);
  rest(AT_REST_MS);
  printf("one is woken: %d, ends: %d, ", count, ended(all));
  for (int64_t end = now_ms() + PATIENCE_MS; count < SLEEPERS && now_ms() < end; rest(1)) count += wake(&wide, INT_MAX);
  for (int at = 0; at < SLEEPERS; at++) pthread_join(all[at].thread, NULL);
  printf("then all: %d, end: %d\n", count, ended(all));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "answers") == 0) answers();
  if (strcmp(scene, "long") == 0) long_times();
  if (strcmp(scene, "one-queue") == 0) one_queue();
  return 0;
}
