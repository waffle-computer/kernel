// Says that it runs, and then computes for good.
#include <stdio.h>

int main(void) {
  puts("computes");
  fflush(stdout);
  for (;;);
}
