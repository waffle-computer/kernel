/* Prints much and exits at once, while its other threads run and sleep. All of it has to arrive. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { WORDS = 20000 };
static atomic_int goes_on = 1;
static void *spins(void *arg) {
  while (goes_on) continue;
  return arg;
}
static void *sleeps_long(void *arg) {
  for (;;) rest(PATIENCE_MS);
}
static void *prints(void *arg) {
  for (int at = 0; at < WORDS; at++) printf("%d\n", at);
  printf("the last word");
  exit(3);
}

int main(int count, char **args) {
  start(spins, NULL);
  start(sleeps_long, NULL);
  if (strcmp(args[1], "first") == 0) prints(NULL);
  start(prints, NULL);
  sleeps_long(NULL);
}
