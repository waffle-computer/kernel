/* Memory that a program gets is zero, whatever others have left where it comes from. */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

enum { MIB = 1 << 20, MARK = 0x5a };

/* The first byte of `size` new ones. */
static inline volatile char *more(size_t size) {
  void *from = sbrk((intptr_t)size);
  if (from != (void *)-1) return from;
  puts("no memory");
  _exit(3);
}
/* Each byte, because a program looks at one of its own to see whether its memory has been filled in already. */
static inline void mark(volatile char *from, size_t size) {
  for (size_t at = 0; at < size; at++) from[at] = MARK;
}
static inline size_t count_marks(const volatile char *from, size_t size) {
  size_t found = 0;
  for (size_t at = 0; at < size; at++) found += from[at] != 0;
  return found;
}
