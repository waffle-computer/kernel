/* Waits on a word of memory, of 32 and of 64 bits: the answers, the times, and who is woken. */
#include "common.h"
#include "futex.h"
#include <pthread.h>
#include <semaphore.h>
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

/*
 * Whoever waits longest is woken first. Nobody can see when a thread has begun to wait, so one may come too late for its
 * place, and there are three tries. In the wrong order they would not come by chance.
 */
static int are_in_order(void) {
  struct sleeper all[SLEEPERS];
  int right = 0;
  for (int at = 0; at < SLEEPERS; at++) {
    all[at] = (struct sleeper){.ns = FOREVER};
    begin_sleep(&all[at]);
    rest(AT_REST_MS);
  }
  for (int at = 0; at < SLEEPERS; at++) {
    if (wake_one(&all[at]) != 1) give_up("nobody was there to wake");
    int64_t end = now_ms() + PATIENCE_MS;
    while (ended(all) <= at && now_ms() < end) rest(1);
    right += all[at].is_over;
  }
  for (int at = 0; at < SLEEPERS; at++) pthread_join(all[at].thread, NULL);
  return right == SLEEPERS;
}
static void in_order(void) {
  int is_right = 0;
  for (int time = 0; time < 3 && !is_right; time++) is_right = are_in_order();
  printf("each wake reaches the one that waits longest: %d\n", is_right);
}

/*
 * A handler interrupts a wait and waits itself, for something else. Whoever wakes that has to reach it. The time is
 * only there to end the case. Nobody can see whether a thread waits by now, and a slow one may not get that far in a
 * round. So there are ten rounds, and the wake has to arrive in each.
 */
enum { ROUNDS = 10 };
static sem_t outer, inner;
static atomic_int handlers_in, handlers_out, inner_error;
static void waits_inside(int signal) {
  struct timespec end;
  clock_gettime(CLOCK_REALTIME, &end);
  end.tv_sec += 5;
  handlers_in++;
  int error = 0;
  while (sem_timedwait(&inner, &end) != 0 && (error = errno) == EINTR) error = 0;
  inner_error = error;
  handlers_out++;
}
static void *waits_outside(void *arg) {
  while (sem_wait(&outer) != 0) continue;
  return arg;
}
static int in_handler(void) {
  sem_init(&outer, 0, 0);
  sem_init(&inner, 0, 0);
  signal(SIGUSR1, waits_inside);
  pthread_t thread = start(waits_outside, NULL);
  int round = 0;
  while (round < ROUNDS && inner_error == 0) {
    rest(AT_REST_MS);
    pthread_kill(thread, SIGUSR1);
    until(&handlers_in, ++round);
    rest(AT_REST_MS);
    sem_post(&inner);
    // A wake for the wait around it must not be the one that ends the wait in the handler.
    until(&handlers_out, round);
  }
  sem_post(&outer);
  pthread_join(thread, NULL);
  printf("the wait in the handler: %s, and the one around it ends too\n", inner_error ? error_name(inner_error) : "woken");
  return inner_error != 0;
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "answers") == 0) answers();
  if (strcmp(scene, "long") == 0) long_times();
  if (strcmp(scene, "in-handler") == 0) return in_handler();
  if (strcmp(scene, "one-queue") == 0) one_queue();
  if (strcmp(scene, "in-order") == 0) in_order();
  return 0;
}
