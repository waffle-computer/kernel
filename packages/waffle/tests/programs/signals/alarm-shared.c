// An alarm belongs to the process: whichever thread sets it, all see it, and it outlives that thread and an `exec`.
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t rang;
static char *self;

static void ring(int number) {
  (void)number;
  rang++;
}

static void rest(int ms) {
  struct timespec left = {ms / 1000, ms % 1000 * 1000000L};
  while (nanosleep(&left, &left) && errno == EINTR) {}
}

static void set(int ms, int every) {
  struct itimerval timer = {{every / 1000, every % 1000 * 1000}, {ms / 1000, ms % 1000 * 1000}};
  setitimer(ITIMER_REAL, &timer, NULL);
}

static void *set_soon(void *none) {
  set(300, 0);
  return none;
}
static void *set_and_stay(void *none) {
  set(800, 0);
  rest(60000);
  return none;
}
static void *stop(void *before) {
  *(unsigned *)before = alarm(0);
  return NULL;
}
static void *look(void *timer) {
  getitimer(ITIMER_REAL, timer);
  return NULL;
}
static void *start_next(void *step) {
  execlp(self, self, (char *)step, NULL);
  return NULL;
}

static void run(void *(*body)(void *), void *arg) {
  pthread_t thread;
  pthread_create(&thread, NULL, body, arg);
  pthread_join(thread, NULL);
}

static void goes_on(const char *what) {
  struct itimerval left;
  getitimer(ITIMER_REAL, &left);
  int is_set = left.it_value.tv_sec || left.it_value.tv_usec;
  rest(1500);
  printf("%s: %s, rang %d\n", what, is_set ? "set" : "not set", (int)rang);
  rang = 0;
}

int main(int count, char **args) {
  self = args[0];
  setvbuf(stdout, NULL, _IONBF, 0);
  signal(SIGALRM, ring);
  int step = count > 1 ? atoi(args[1]) : 0;
  if (step == 2) {
    goes_on("set by the first thread, exec by another");
    return 0;
  }
  if (step == 1) {
    goes_on("set by another thread, exec by the first");
    set(800, 0);
    run(start_next, "2");
    return 1;
  }

  run(set_soon, NULL);
  rest(700);
  printf("set by a thread that has ended: rang %d\n", (int)rang);

  unsigned before = 99;
  alarm(5);
  run(stop, &before);
  unsigned after = alarm(0);
  printf("stopped by another thread: %u, and then %u\n", before, after);

  struct itimerval seen = {0};
  set(5000, 250);
  run(look, &seen);
  set(0, 0);
  printf("seen by another thread: %s, every %ld ms\n", seen.it_value.tv_sec >= 4 ? "right" : "nothing", (long)seen.it_interval.tv_usec / 1000);

  pthread_t thread;
  pthread_create(&thread, NULL, set_and_stay, NULL);
  rest(200);
  start_next("1");
  return 1;
}
