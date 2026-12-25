/*
 * clang lets a function that calls nothing keep up to 128 bytes below the stack pointer without lowering it. `adds_up` does
 * so, and spends nearly all the time in its loop, so signals come while its block is in use. No handler may write into it,
 * and one that jumps out must leave the stack as deep as it was.
 */
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>

enum { WORDS = 24, TURNS = 2000000, SIGNALS = 50, EVERY_US = 2000 };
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

/* Answers how many of its words are wrong at the end. Volatile, or they would never be in memory. */
static __attribute__((noinline)) int adds_up(unsigned first) {
  volatile unsigned words[WORDS];
  for (unsigned at = 0; at < WORDS; at++) words[at] = first + at;
  for (unsigned turn = 0; turn < TURNS; turn++) words[turn % WORDS] += 1;
  int wrong = 0;
  for (unsigned at = 0; at < WORDS; at++) wrong += words[at] != first + at + TURNS / WORDS + (at < TURNS % WORDS);
  return wrong;
}
static __attribute__((noinline)) uintptr_t depth(void) { return (uintptr_t)__builtin_frame_address(0); }

static int keeps_locals(void) {
  int calls = 0, damaged = 0;
  often(returns);
  for (; handled < SIGNALS; calls++) damaged += adds_up((unsigned)calls) > 0;
  if (damaged) fprintf(stderr, "%d of %d calls lost some\n", damaged, calls);
  puts(damaged ? "a handler wrote over the locals of a function" : "every function kept its locals");
  return damaged > 0;
}
static int comes_back(void) {
  uintptr_t before = depth();
  volatile int moved = 0;
  if (sigsetjmp(outside, 1)) moved += depth() != before;
  else often(jumps);
  while (handled < SIGNALS) adds_up(0);
  /* A jump out of `puts` would come back here and say it twice. */
  signal(SIGALRM, SIG_IGN);
  puts(moved ? "a jump left the stack at another depth" : "every jump left the stack as deep as before");
  return moved > 0;
}

int main(int count, char **arguments) {
  return count > 1 && !strcmp(arguments[1], "jumps") ? comes_back() : keeps_locals();
}
