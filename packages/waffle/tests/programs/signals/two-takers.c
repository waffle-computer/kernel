/* Two threads that both let two signals through: each signal runs its handler once, whoever takes it. */
#include "threads.h"
#include <pthread.h>
#include <signal.h>

enum { ROUNDS = 300 };
static atomic_int first, second, is_over;
static void count(int signal) {
  if (signal == SIGINT) first++;
  else second++;
}
static void *call(void *arg) {
  while (!is_over) getppid();
  return NULL;
}

int main(void) {
  begin();
  signal(SIGINT, count);
  signal(SIGTERM, count);
  pthread_t threads[2];
  for (int at = 0; at < 2; at++) pthread_create(&threads[at], NULL, call, NULL);
  sigset_t set = both_of(SIGINT, SIGTERM);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  int round = 0, missed = 0;
  while (round < ROUNDS && !missed) {
    round++;
    kill(getpid(), SIGINT);
    kill(getpid(), SIGTERM);
    missed = !becomes(&first, round) || !becomes(&second, round);
  }
  is_over = 1;
  for (int at = 0; at < 2; at++) pthread_join(threads[at], NULL);
  printf("%d rounds, handled %d and %d\n", round, first, second);
  return 0;
}
