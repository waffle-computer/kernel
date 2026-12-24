/*
 * Each handler sends the next signal, which waits until this one is over. So the handlers run one after another, and each
 * finds the stack as the first one did. If one began before the last had returned, this many would need a stack each.
 */
#include "common.h"

enum { MANY = 5000, NEAR = 1024 };
static volatile int runs;
static uintptr_t lowest = UINTPTR_MAX, highest;

static void handler(int signal) {
  volatile char here = 0;
  uintptr_t at = (uintptr_t)&here;
  if (at < lowest) lowest = at;
  if (at > highest) highest = at;
  if (++runs < MANY) kill(getpid(), signal);
}

int main(void) {
  begin();
  signal(SIGUSR1, handler);
  kill(getpid(), SIGUSR1);
  printf("handled %d of %d\n", runs, MANY);
  printf("%s\n", highest - lowest < NEAR ? "each at the same place of the stack" : "each deeper in the stack");
  return 0;
}
