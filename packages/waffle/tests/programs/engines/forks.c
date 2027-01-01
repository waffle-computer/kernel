/* Nobody has prepared this program for the kernel. It has children all the same, while its other thread computes. */
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/wait.h>
#include "asks.h"
#include "../kernel-fork-call.h"

enum { CHILDREN = 20, OFTEN = 1000 };
static atomic_int counted;
static int data = 1;

/* Only its questions let the kernel hold it, because its loop has no checkpoints. */
static void *count(void *unused) {
  (void)unused;
  for (;;)
    if (++counted % OFTEN == 0) ask_whether_to_stop();
}
static int looks(void *number) {
  int seen = data == *(int *)number;
  data = 0;
  return seen ? 3 : 4;
}
int main(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, count, NULL) != 0) return 1;
  /* Or all children could be over before it computes. */
  while (counted == 0) sched_yield();
  int right = 0;
  for (; data <= CHILDREN; data++) {
    int status = 0, number = data;
    pid_t child = fork_call(looks, &number);
    right += child > 0 && waitpid(child, &status, 0) == child && status == 3 << 8;
  }
  printf("%d of %d children are right, and the thread counted: %d\n", right, CHILDREN, counted > 0);
  return 0;
}
