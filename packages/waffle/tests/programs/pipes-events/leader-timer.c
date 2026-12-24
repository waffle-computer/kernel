/* The timer of a process goes on when its first thread has ended. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

static timer_t silent, loud;
static void *stay(void *first) {
  struct itimerspec left;
  sigset_t chosen = set_of(SIGUSR1);
  pthread_join(*(pthread_t *)first, NULL);
  timer_gettime(silent, &left);
  printf("time is left: %d\n", left.it_value.tv_sec > 0);
  struct itimerspec soon = {.it_value = {0, MS_NS}};
  timer_settime(loud, 0, &soon, NULL);
  printf("it rings: %d\n", sigwaitinfo(&chosen, NULL) == SIGUSR1);
  exit(0);
}
int main(void) {
  static pthread_t first;
  pthread_t thread;
  begin();
  sigset_t chosen = set_of(SIGUSR1);
  pthread_sigmask(SIG_BLOCK, &chosen, NULL);
  struct sigevent none = {.sigev_notify = SIGEV_NONE}, event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR1};
  sure(timer_create(CLOCK_MONOTONIC, &none, &silent), "timer_create");
  sure(timer_create(CLOCK_MONOTONIC, &event, &loud), "timer_create");
  struct itimerspec later = {.it_value = {60, 0}};
  timer_settime(silent, 0, &later, NULL);
  first = pthread_self();
  errno = pthread_create(&thread, NULL, stay, &first);
  if (errno != 0) give_up("pthread_create");
  pthread_exit(NULL);
}
