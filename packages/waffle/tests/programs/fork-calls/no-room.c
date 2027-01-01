/* There is no room for one more process, or for one more memory. Who asks hears it, and nothing is left of the try. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <sys/resource.h>

enum { MOST = 100, LIMIT = 12, TIMES = 3 };
static int hold[2];
static pid_t children[MOST];

static int stays(void *unused) {
  (void)unused;
  close(hold[1]);
  hear(hold[0]);
  return RIGHT;
}
/* Has children that stay until one is refused, lets them go, and answers how many there were. */
static int fill(int *refused, int *right) {
  int count = 0;
  *refused = 0;
  two_ends(hold);
  for (; count < MOST; count++) {
    children[count] = fork_call(stays, NULL);
    if (children[count] >= 0) continue;
    *refused = errno;
    break;
  }
  close(hold[0]);
  close(hold[1]);
  for (int at = 0; at < count; at++) *right += is_right(children[at]);
  return count;
}
static void fill_often(void) {
  int refused, right = 0, count = fill(&refused, &right), same = 1, all = count;
  for (int time = 1; time < TIMES; time++) {
    int again;
    int next = fill(&again, &right);
    same &= next == count && again == refused;
    all += next;
  }
  printf("%s, as many each time: %d, all of them right: %d\n", error_name(refused), same, right == all);
}
static void processes(char **args) {
  (void)args;
  begin_to_compute();
  must(setrlimit(RLIMIT_NPROC, &(struct rlimit){LIMIT, LIMIT}), "setrlimit");
  fill_often();
  printf("the thread goes on: %d\n", goes_on());
}
static void memories(char **args) {
  (void)args;
  begin_to_compute();
  fill_often();
  printf("the thread goes on: %d\n", goes_on());
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"processes", processes}, {"memories", memories}, {0}}, args);
}
