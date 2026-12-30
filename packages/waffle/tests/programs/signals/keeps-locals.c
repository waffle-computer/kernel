/*
 * clang lets a function that calls nothing keep its locals below the stack pointer without lowering it: up to 128 bytes, and
 * up to 112 more for an alignment of 128. `plain` and `aligned` do so, and spend nearly all the time in a loop, so signals
 * come while their words are in use. No handler may write into these, and one that jumps out must leave the stack as deep as
 * it was.
 */
#include <alloca.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>

enum { WORDS = 24, TURNS = 2000000, SIGNALS = 50, EVERY_US = 2000, DEPTHS = 8, DEEPER = 16 };
#define APART static __attribute__((noinline))
static volatile sig_atomic_t handled;
static sigjmp_buf outside;

/* With a frame of its own, larger than what lies below the stack pointer. */
static void returns(int signal) {
  volatile char frame[512];
  memset((void *)frame, 0xa5, sizeof frame);
  handled += frame[signal] != 0;
}
static void jumps(int signal) {
  returns(signal);
  siglongjmp(outside, 1);
}
static void often(void (*handler)(int)) {
  struct sigaction action = {.sa_handler = handler};
  struct itimerval every = {{0, EVERY_US}, {0, EVERY_US}};
  sigaction(SIGALRM, &action, NULL);
  setitimer(ITIMER_REAL, &every, NULL);
}

/* Answers how many of the words are wrong at the end. Volatile, or they would never be in memory. */
static inline __attribute__((always_inline)) int adds_up(volatile unsigned *words, unsigned first) {
  for (unsigned at = 0; at < WORDS; at++) words[at] = first + at;
  for (unsigned turn = 0; turn < TURNS; turn++) words[turn % WORDS] += 1;
  int wrong = 0;
  for (unsigned at = 0; at < WORDS; at++) wrong += words[at] != first + at + TURNS / WORDS + (at < TURNS % WORDS);
  return wrong;
}
APART int plain(unsigned first) {
  volatile unsigned words[WORDS];
  return adds_up(words, first);
}
APART int aligned(unsigned first) {
  _Alignas(128) volatile unsigned words[WORDS];
  return adds_up(words, first);
}
/* How far down the aligned words are depends on the stack pointer, so each `step` begins with another one. */
APART int at_depth(int step, int (*run)(unsigned), unsigned first) {
  volatile char *room = alloca(DEEPER * (step + 1));
  room[0] = 1;
  return run(first) + (room[0] != 1);
}
APART uintptr_t depth(void) { return (uintptr_t)__builtin_frame_address(0); }

static int kept_by(const char *name, int (*run)(unsigned)) {
  int calls = 0, damaged = 0;
  for (int step = 0; step < DEPTHS; step++)
    for (int end = handled + SIGNALS / DEPTHS; handled < end; calls++) damaged += at_depth(step, run, (unsigned)calls) > 0;
  if (damaged) fprintf(stderr, "%s: %d of %d calls lost some\n", name, damaged, calls);
  printf("%s: %s\n", name, damaged ? "a handler wrote over them" : "kept");
  return damaged == 0;
}
static int keeps_locals(void) {
  often(returns);
  int is_kept = kept_by("locals", plain);
  is_kept &= kept_by("locals aligned to 128", aligned);
  return !is_kept;
}
static int comes_back(void) {
  uintptr_t before = depth();
  volatile int moved = 0;
  if (sigsetjmp(outside, 1)) moved += depth() != before;
  else often(jumps);
  while (handled < SIGNALS) plain(0);
  /* A jump out of `puts` would come back here and say it twice. */
  signal(SIGALRM, SIG_IGN);
  puts(moved ? "a jump left the stack at another depth" : "every jump left the stack as deep as before");
  return moved > 0;
}

int main(int count, char **arguments) {
  return count > 1 && !strcmp(arguments[1], "jumps") ? comes_back() : keeps_locals();
}
