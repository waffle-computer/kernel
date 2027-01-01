/* A `vfork` child has the memory of its parent, and has a child in a copy of it. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#ifdef __wasi__
#include "../kernel-vfork.h"
#else
#define kernel_vfork vfork
#endif

static volatile int data = 1;

static int looks(void *unused) {
  (void)unused;
  int found = data;
  data = 9;
  return found == 2 ? RIGHT : FAULT;
}
int main(int count, char **args) {
  (void)args;
  begin();
  /* It never does. But Wafflify takes a program for threads that forks only when it can start one. */
  if (count > 1) begin_to_compute();
  /* The build looks for `fork (` to give a program what `vfork` needs. */
  pid_t child = kernel_vfork();
  if (child == 0) {
    data = 2;
    _exit(is_right(child_of(looks, NULL)) && data == 2 ? RIGHT : FAULT);
  }
  printf("the child of the one that borrows is right: %d\n", is_right(checked(child)));
  printf("its parent has what it wrote: %d\n", data == 2);
  return 0;
}
