/*
 * Compiled with STACK_COMPILE_FLAGS, as our build tools compile programs. Without them clang keeps `alloca` and arrays of
 * variable length below the stack pointer in a function that calls nothing, whatever their size, and no dispatcher of
 * signals can step over that. `array` and `room` spend nearly all the time in a loop, so signals come while their words
 * are in use, and no handler may write into these.
 */
#include <alloca.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>

enum { TURNS = 2000000, SIGNALS = 50, EVERY_US = 2000 };
#define APART static __attribute__((noinline))
static volatile sig_atomic_t handled;
/* Volatile, so the compiler doesn't know the size. That is far more than any dispatcher steps over. */
static volatile unsigned count = 1000;

static void handler(int signal) {
  volatile char frame[512];
  memset((void *)frame, 0xa5, sizeof frame);
  handled += frame[signal] != 0;
}
/* Answers how many of the words are wrong at the end. Volatile, or they would never be in memory. */
static inline __attribute__((always_inline)) unsigned adds_up(volatile unsigned *words, unsigned size, unsigned first) {
  for (unsigned at = 0; at < size; at++) words[at] = first + at;
  for (unsigned turn = 0; turn < TURNS; turn++) words[turn % size] += 1;
  unsigned wrong = 0;
  for (unsigned at = 0; at < size; at++) wrong += words[at] != first + at + TURNS / size + (at < TURNS % size);
  return wrong;
}
APART unsigned array(unsigned first) {
  unsigned size = count;
  volatile unsigned words[size];
  return adds_up(words, size, first);
}
APART unsigned room(unsigned first) {
  unsigned size = count;
  return adds_up(alloca(size * sizeof(unsigned)), size, first);
}
static int kept_by(const char *name, unsigned (*run)(unsigned)) {
  unsigned calls = 0, damaged = 0;
  for (int end = handled + SIGNALS; handled < end; calls++) damaged += run(calls) > 0;
  if (damaged) fprintf(stderr, "%s: %u of %u calls lost some\n", name, damaged, calls);
  printf("%s: %s\n", name, damaged ? "a handler wrote over it" : "kept");
  return damaged == 0;
}

int main(void) {
  struct sigaction action = {.sa_handler = handler};
  struct itimerval every = {{0, EVERY_US}, {0, EVERY_US}};
  sigaction(SIGALRM, &action, NULL);
  setitimer(ITIMER_REAL, &every, NULL);
  int is_kept = kept_by("an array of variable length", array);
  is_kept &= kept_by("alloca", room);
  return !is_kept;
}
