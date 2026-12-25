/* engine ROUNDS [signal]: computes for so many rounds, or for good with 0, and asks after each whether to stop. */
#include "asks.h"
#include <stdio.h>
#include <stdlib.h>

int main(int count, char **words) {
  long rounds = atol(words[1]);
  if (count > 2) send_signal();
  for (long round = 0; rounds == 0 || round < rounds; round++) {
    for (volatile int step = 0; step < 1000; step++) {
    }
    ask_whether_to_stop();
  }
  printf("took signal %d\n", take_signal());
  return 0;
}
