/* Prints what it was started with, so that an interpreter of scripts can be seen. */
#include <stdio.h>

int main(int count, char **args) {
  printf("%d", count);
  for (int at = 0; at < count; at++) printf(" [%s]", args[at]);
  puts("");
  return 0;
}
