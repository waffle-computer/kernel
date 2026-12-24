// A thread sets an alarm and ends at once, so another one has to hear it: one that computes, or the next program.
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

// Whether the thread is gone before the first one looks again differs, so it takes several.
enum { COMPUTED = 5, PROGRAMS = 12, SOON_MS = 50, HANG_MS = 2000 };
static volatile sig_atomic_t rang;

static void ring(int number) {
  (void)number;
  rang++;
}
static long now(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1000 + time.tv_nsec / 1000000;
}
static void *set_and_end(void *none) {
  // The other one waits for this thread by then.
  usleep(5000);
  struct itimerval timer = {{0, 0}, {0, SOON_MS * 1000}};
  setitimer(ITIMER_REAL, &timer, NULL);
  return none;
}
static void rest(void) { usleep(HANG_MS * 1000); }
static void go_on(void) {}
/** Whether it never rang. */
static int is_lost(void (*meanwhile)(void)) {
  for (long end = now() + HANG_MS; !rang && now() < end;) meanwhile();
  int lost = !rang;
  rang = 0;
  return lost;
}

int main(int count, char **args) {
  signal(SIGALRM, ring);
  pthread_t thread;
  int round = count > 1 ? atoi(args[1]) : 0;
  int lost = count > 2 ? atoi(args[2]) : 0;
  if (round == 0) {
    int unheard = 0;
    for (int i = 0; i < COMPUTED; i++) {
      pthread_create(&thread, NULL, set_and_end, NULL);
      pthread_detach(thread);
      unheard += is_lost(go_on);
    }
    printf("the first thread computes: lost %d of %d\n", unheard, COMPUTED);
    fflush(stdout);
  } else {
    lost += is_lost(rest);
  }
  if (round == PROGRAMS) {
    printf("it starts the next program: lost %d of %d\n", lost, PROGRAMS);
    return 0;
  }
  pthread_create(&thread, NULL, set_and_end, NULL);
  pthread_join(thread, NULL);
  char next[16], so_far[16];
  sprintf(next, "%d", round + 1);
  sprintf(so_far, "%d", lost);
  execlp(args[0], args[0], next, so_far, NULL);
  return 1;
}
