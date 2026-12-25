/* A program whose library is a file of its own in the page. With a word, the library computes and never comes back. */
#include "../../../../programs/linking/core.h"
#include <stdio.h>

int main(int count, char **words) {
  (void)words;
  int numbers[] = {1, 2, 3};
  printf("%s: %d\n", plugins[0]->name, plugins[0]->sum(numbers, 3));
  fflush(stdout);
  if (count > 1) plugins[0]->work();
  return 0;
}
