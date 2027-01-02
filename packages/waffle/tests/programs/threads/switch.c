// Three suspended stacks. The first caller resumes in the middle, then last, then first.
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include "common.h"

enum { THREADS = 3, ROUNDS = 3 };
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static _Thread_local volatile int local;
static int waiting, turn, completed;

static void *work(void *arg) {
  int id = *(int *)arg;
  volatile int stack = id;
  pthread_mutex_lock(&lock);
  for (int round = 0; round < ROUNDS; round++) {
    local = round * THREADS + id;
    errno = id;
    waiting++;
    pthread_cond_broadcast(&changed);
    while (turn != id) pthread_cond_wait(&changed, &lock);
    if (errno != id || stack != id || local != round * THREADS + id) give_up("thread state");
    completed++;
    turn = 0;
    pthread_cond_broadcast(&changed);
  }
  pthread_mutex_unlock(&lock);
  return arg;
}

int main(void) {
  int ids[] = {1, 2, 3};
  const int order[][THREADS] = {{2, 1, 3}, {3, 2, 1}, {1, 3, 2}};
  pthread_t threads[THREADS];
  for (int i = 0; i < THREADS; i++) threads[i] = start(work, &ids[i]);
  pthread_mutex_lock(&lock);
  for (int round = 0; round < ROUNDS; round++) {
    while (waiting != (round + 1) * THREADS) pthread_cond_wait(&changed, &lock);
    for (int i = 0; i < THREADS; i++) {
      turn = order[round][i];
      pthread_cond_broadcast(&changed);
      while (turn) pthread_cond_wait(&changed, &lock);
    }
  }
  pthread_mutex_unlock(&lock);
  for (int i = 0; i < THREADS; i++) {
    void *result;
    if (pthread_join(threads[i], &result) || result != &ids[i]) give_up("join");
  }
  printf("%d turns\n", completed);
}
