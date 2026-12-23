/* A signal that comes just as a sleep ends by itself runs its handler, in the first thread and in a second one. */
#include "threads.h"
#include <pthread.h>
#include <signal.h>

enum { ROUNDS = 100, TIME_US = 2000 };
/* The clocks of browsers are coarse. */
enum { CLEARLY_US = 200 };
static atomic_int asked, runs, sent, wrong, late, told, came_before, before, after;
static _Atomic int64_t sent_at;
static pthread_t sleeper;
static void count(int signal) { runs++; }

static int64_t now_us(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000000 + now.tv_nsec / 1000;
}
/*
 * Sends it around the time when the sleep is over. When the handler ran before the sleep returned, the next signal comes a
 * little later, and otherwise earlier. So the time stays where the sleep ends, however long that takes on this machine.
 */
static void *send(void *arg) {
  int64_t delay = TIME_US, step = 100;
  int was_before = 1;
  for (int round = 1; round <= ROUNDS; round++) {
    while (asked < round) sched_yield();
    int64_t until = now_us() + delay;
    while (now_us() < until) continue;
    pthread_kill(sleeper, SIGUSR1);
    sent_at = now_us();
    sent = round;
    while (told < round) sched_yield();
    step = came_before == was_before ? step * 2 : step / 2;
    if (step < 10) step = 10;
    if (step > TIME_US / 4) step = TIME_US / 4;
    was_before = came_before;
    delay += was_before ? step : -step;
    if (delay < 0) delay = 0;
  }
  return NULL;
}
static void *sleep_often(void *arg) {
  for (int round = 1; round <= ROUNDS; round++) {
    struct timespec time = {0, TIME_US * 1000};
    asked = round;
    int result = nanosleep(&time, NULL);
    int handled = runs == round;
    int64_t ended_at = now_us();
    if (result != 0 && (errno != EINTR || !handled)) wrong++;
    while (sent < round) continue;
    if (!handled && sent_at + CLEARLY_US < ended_at) late++;
    /* It has come by now, so the handler runs soon, if the signal isn't lost. */
    for (int tries = 0; runs < round && tries < 100; tries++) rest(1);
    if (runs != round) wrong++;
    came_before = handled;
    if (handled) before++;
    else after++;
    told = round;
  }
  return NULL;
}
static void check(const char *who, int is_main) {
  pthread_t sender;
  asked = runs = sent = wrong = late = told = before = after = 0;
  if (is_main) {
    sleeper = pthread_self();
    pthread_create(&sender, NULL, send, NULL);
    sleep_often(NULL);
    pthread_join(sender, NULL);
  } else {
    pthread_create(&sleeper, NULL, sleep_often, NULL);
    send(NULL);
    pthread_join(sleeper, NULL);
  }
  /* A few may only look late: the thread can lose the processor between its look at `runs` and at the clock. */
  printf("%s: handled %d, wrong %d, often late %d", who, runs, wrong, late > ROUNDS / 20);
  printf(", some before the return %d, some after it %d\n", before > 0, after > 0);
}

int main(void) {
  begin();
  signal(SIGUSR1, count);
  check("the first thread", 1);
  check("a second thread", 0);
  return 0;
}
