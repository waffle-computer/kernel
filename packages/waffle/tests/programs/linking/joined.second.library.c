#define IS_LIBRARY
#include "joined.h"
#include "library.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int compare_numbers(const void *left, const void *right) {
  return *(const int *)left - *(const int *)right;
}
static int (*compare(void))(const void *, const void *) { return compare_numbers; }

static int largest(const int *numbers, size_t count) {
  int most = numbers[0];
  for (size_t i = 1; i < count; i++) most = numbers[i] > most ? numbers[i] : most;
  library_checkpoint();
  return most;
}
/* More than the program had at first, so its memory grows. */
static char *make(size_t length) {
  char *text = malloc(length + 1);
  memset(text, 'x', length);
  text[length] = 0;
  return text;
}
static void prints(void) { puts("a line of the library"); }
static long long mixed(long long wide, double part, char small) { return wide + (long long)(part * 8) + small; }
static double half(int number) { return number / 2.0; }
static int many(int number) {
  switch (number) {
    case 1: return 11;
    case 2: return 22;
    case 3: return 33;
    case 4: return 44;
    default: return 0;
  }
}

static const struct plugin plugin = {"second", largest, 0};
static const struct second all = {compare, make, prints, mixed, half, many};
__attribute__((constructor)) static void construct(void) {
  plugin_register(&plugin);
  joined_second(&all);
}
