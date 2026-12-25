/*
 * Nearly all its time goes into `calloc`, which clears a large block while the C library holds a lock of its own. No handler
 * runs meanwhile, so each Ctrl-C comes when it has to be left for later. It says how many have reached the handler, and ends
 * after the last one.
 */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>

enum { BLOCK_BYTES = 8 << 20 };
static volatile sig_atomic_t pressed;
static void on_press(int signal) {
  (void)signal;
  pressed++;
}

int main(int count, char **arguments) {
  int last = count > 1 ? atoi(arguments[1]) : 1;
  struct sigaction action = {.sa_handler = on_press};
  sigaction(SIGINT, &action, NULL);
  setvbuf(stdout, NULL, _IOLBF, 0);
  puts("pressed 0");
  for (int told = 0; told < last;) {
    /* Volatile, or the compiler leaves out a block that nobody uses. */
    void *volatile block = calloc(1, BLOCK_BYTES);
    if (!block) return 1;
    free(block);
    if (pressed == told) continue;
    told = pressed;
    printf("pressed %d\n", told);
  }
  return 0;
}
