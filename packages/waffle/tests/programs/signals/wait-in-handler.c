/* A handler that runs while its thread waits, and waits for something else itself. Each wait gets its own wake-up. */
#include "threads.h"
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>

enum { RAISE_MS = 1000 };
static sem_t outer, inner;
static atomic_int inside, handled, ended, raised;

static struct timespec later(int ms) {
  struct timespec time;
  clock_gettime(CLOCK_REALTIME, &time);
  time.tv_sec += ms / 1000;
  return time;
}
static int64_t now_ms(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * INT64_C(1000) + time.tv_nsec / MS_NS;
}
/* The time limit is only there so that the case ends when nobody wakes it. */
static int comes_in_time(sem_t *what) {
  struct timespec end = later(PATIENCE_MS);
  while (sem_timedwait(what, &end) != 0)
    if (errno != EINTR) return 0;
  return 1;
}

static void waits(int signal) {
  inside++;
  handled += comes_in_time(&inner);
}
static void raises(int signal) {
  raise(SIGUSR2);
  handled++;
}
static void counts(int signal) { raised++; }
static void *around(void *arg) {
  ended = comes_in_time(&outer);
  return arg;
}
static void *for_ever(void *arg) {
  for (;;) sem_wait(&outer);
  return arg;
}

static pthread_t start_in_handler(void) {
  inside = handled = ended = 0;
  sem_init(&outer, 0, 0);
  sem_init(&inner, 0, 0);
  pthread_t thread;
  pthread_create(&thread, NULL, around, NULL);
  rest(AT_REST_MS);
  pthread_kill(thread, SIGUSR1);
  becomes(&inside, 1);
  rest(AT_REST_MS);
  return thread;
}
static void inner_first(void) {
  pthread_t thread = start_in_handler();
  sem_post(&inner);
  int is_woken = becomes(&handled, 1);
  sem_post(&outer);
  pthread_join(thread, NULL);
  printf("the handler is woken: %d, then the wait around it: %d\n", is_woken, ended);
}
static void outer_first(void) {
  pthread_t thread = start_in_handler();
  sem_post(&outer);
  rest(AT_REST_MS);
  int is_early = handled || ended;
  sem_post(&inner);
  pthread_join(thread, NULL);
  printf("the other wake-up ends the handler: %d, both end: %d\n", is_early, handled && ended);
}
/* `raise` takes a lock that the sender of the first signal often still has. */
static void with_raise(void) {
  handled = 0;
  signal(SIGUSR1, raises);
  pthread_t thread;
  pthread_create(&thread, NULL, for_ever, NULL);
  int sent = 0, is_missing = 0;
  for (int64_t end = now_ms() + RAISE_MS; now_ms() < end && !is_missing;) {
    pthread_kill(thread, SIGUSR1);
    sent++;
    /* It looks without a pause, so the next signal comes as soon as it can. */
    for (int64_t limit = now_ms() + PATIENCE_MS; handled < sent && !is_missing;) is_missing = now_ms() > limit;
  }
  printf("handlers that never end: %d, signals of their own that are lost: %d\n", sent - handled, sent - raised);
}

int main(void) {
  begin();
  signal(SIGUSR1, waits);
  signal(SIGUSR2, counts);
  inner_first();
  outer_first();
  with_raise();
  fflush(stdout);
  _exit(0);
}
