/* The core of the guide "Join a program with its libraries". */
#include <stdio.h>
#include <stdlib.h>

/* Each library gets its memory here, once. */
void *library_memory(size_t size, size_t alignment) {
  if (alignment < sizeof(void *)) alignment = sizeof(void *);
  return aligned_alloc(alignment, (size + alignment - 1) / alignment * alignment);
}

static int (*evaluate)(const char *text);
void engine_register(int (*function)(const char *text)) { evaluate = function; }

int main(int count, char **words) {
  if (count < 2 || !evaluate) return 2;
  printf("%d\n", evaluate(words[1]));
  return 0;
}
