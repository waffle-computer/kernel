/* The library of `parts.c`. */
#include "../../../../programs/linking/library.h"

static int sum(const int *numbers, size_t count) {
  int all = 0;
  library_checkpoint();
  for (size_t i = 0; i < count; i++) all += numbers[i];
  return all;
}
/* It never asks whether a signal has come. */
static volatile unsigned turns;
static void compute(void) {
  for (;;) turns++;
}
static const struct plugin plugin = {"the library", sum, compute};
__attribute__((constructor)) static void construct(void) { plugin_register(&plugin); }
