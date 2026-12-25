/* The engine of the guide "Join a program with its libraries". It can only add. */
#include <stdlib.h>

void engine_register(int (*function)(const char *text));

static int evaluate(const char *text) {
  int sum = 0;
  for (char *end; *text; text = *end ? end + 1 : end) sum += strtol(text, &end, 10);
  return sum;
}
__attribute__((constructor)) static void construct(void) { engine_register(evaluate); }
