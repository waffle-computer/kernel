// Says that it runs, and then computes for good. It has one thread: programs share Workers, and a second thread could get the Worker of
// the first one, which neither ever gives back.
#include <stdio.h>

int main(void) {
  puts("computes");
  fflush(stdout);
  for (;;);
}
