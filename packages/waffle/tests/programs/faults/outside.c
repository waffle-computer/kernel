/* Reads outside its memory, itself or in the C library. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/uio.h>
#include <unistd.h>

/* An engine makes a trap of an address that it can see in the code. This one it learns only when it gets there. */
static volatile uintptr_t nowhere = (uintptr_t)-16;

int main(int argc, char **argv) {
  const char *how = argc > 1 ? argv[1] : "";
  puts("begins");
  fflush(stdout);
  if (!strcmp(how, "load")) return *(volatile int *)nowhere;
  if (!strcmp(how, "writev")) writev(1, (const struct iovec *)nowhere, 1);
  puts("ends");
  return 0;
}
