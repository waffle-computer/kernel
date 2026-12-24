/*
 * A handler that sends its own signal again. The signal is blocked until the handler returns, so on Linux each run begins
 * where the one before began, and the stack never grows.
 */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

enum { RUNS = 20000 };
static int runs, is_deeper;
static uintptr_t first;
static void again(int signal) {
  char here;
  if (!first) first = (uintptr_t)&here;
  if ((uintptr_t)&here != first) is_deeper = 1;
  if (++runs < RUNS) kill(getpid(), signal);
}
int main(void) {
  signal(SIGUSR1, again);
  kill(getpid(), SIGUSR1);
  printf("%d runs, %s\n", runs, is_deeper ? "one inside another" : "one after another");
  return 0;
}
