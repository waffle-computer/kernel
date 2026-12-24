/* The signal of a timer that a program made with `timer_create`. The argument is the scene. */
#include "threads.h"
#include <pthread.h>
#include <signal.h>

static sigset_t chosen;
static atomic_int runs;
static void count(int signal) { runs++; }

static timer_t make(int signal, int value) {
  struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = signal};
  event.sigev_value.sival_int = value;
  timer_t timer;
  if (timer_create(CLOCK_MONOTONIC, &event, &timer) != 0) {
    printf("timer_create: %s\n", error_name(errno));
    exit(1);
  }
  return timer;
}
/* A timer that rings once has no time left when it has rung. */
static void ring(timer_t timer) {
  struct itimerspec soon = {.it_value = {0, MS_NS}}, left;
  timer_settime(timer, 0, &soon, NULL);
  do {
    rest(1);
    timer_gettime(timer, &left);
  } while (left.it_value.tv_nsec != 0 || left.it_value.tv_sec != 0);
}
static void take(void) {
  siginfo_t info;
  memset(&info, 0, sizeof info);
  int result = sigwaitinfo(&chosen, &info);
  printf("%d, from a timer %d, with %d, rung too often %d\n", result, info.si_code == SI_TIMER, info.si_value.sival_int,
         info.si_overrun);
}
static void unblock(void) { pthread_sigmask(SIG_UNBLOCK, &chosen, NULL); }

/*
 * SIGTTIN waits, and with `has_timer` once more from a timer, beside SIGTSTP, which stops the process first. Then its parent leaves, and
 * nothing of the SIGTTIN is left. It says so at descriptor 3, as watch.c wants it.
 */
static void orphan(int has_timer) {
  struct helper helper = {0};
  signal(SIGHUP, SIG_IGN);
  chosen = both_of(SIGTTIN, SIGTSTP);
  pthread_sigmask(SIG_BLOCK, &chosen, NULL);
  timer_t timer = has_timer ? make(SIGTTIN, 42) : 0;
  begin_helper(&helper);
  kill(getpid(), SIGTTIN);
  kill(getpid(), SIGTSTP);
  if (has_timer) ring(timer);
  tell(3, is_pending(SIGTTIN) ? 'p' : 'n');
  ask(&helper, unblock);
  tell(3, is_pending(SIGTTIN) ? 'p' : 'n');
  signal(SIGTTIN, count);
  unblock();
  rest(20);
  tell(3, '0' + runs);
  end_helper(&helper);
}

int main(int amount, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "orphan") == 0 || strcmp(scene, "orphan-plain") == 0) {
    orphan(strcmp(scene, "orphan") == 0);
    return 0;
  }
  struct helper helper = {0};
  int signal_number = strcmp(scene, "wait") == 0 ? SIGALRM : SIGTSTP;
  chosen = set_of(signal_number);
  pthread_sigmask(SIG_BLOCK, &chosen, NULL);
  timer_t timer = make(signal_number, 42);
  if (strcmp(scene, "wait") == 0) {
    ring(timer);
    take();
    return 0;
  }
  /* Both the timer's signal and one sent with kill wait in the process. */
  if (strcmp(scene, "alone") == 0) setsid();
  begin_helper(&helper);
  kill(getpid(), SIGTSTP);
  ring(timer);
  ask(&helper, unblock);
  printf("pending %d\n", is_pending(SIGTSTP));
  signal(SIGTSTP, count);
  unblock();
  rest(20);
  printf("handled later %d\n", runs);
  end_helper(&helper);
  return 0;
}
