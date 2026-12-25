#include "library.h"
#include <signal.h>
#include <string.h>
#include <unistd.h>

extern char first_line[100];
extern volatile sig_atomic_t rang;

/* Computes until a signal comes, and calls nothing that waits. */
static void compute(void) {
  while (!rang) library_checkpoint();
}
static const struct plugin plugin = {"reader", 0, compute};

__attribute__((constructor)) static void construct(void) {
  plugin_register(&plugin);
  static const char reads[] = "the constructor reads\n";
  if (write(2, reads, sizeof reads - 1) < 0) return;
  size_t length = 0;
  while (length < sizeof first_line - 1 && read(0, first_line + length, 1) == 1 && first_line[length] != '\n') length++;
  first_line[length] = 0;
}
