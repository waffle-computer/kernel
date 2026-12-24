/* A program that breaks in the middle of its work. */
#include "other-half.h"

int main(void) {
  puts("before");
  fflush(stdout);
  __builtin_trap();
}
