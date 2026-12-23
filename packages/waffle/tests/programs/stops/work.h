/* Ways to keep a processor busy for good without a call of the system. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* What a fill or a copy moves at once. A program with threads has less memory. */
#ifndef MOVED
#define MOVED ((size_t)1 << 30)
#endif

/* What the program says once it works: how long one round takes, in nanoseconds. */
typedef int64_t Said;

static int64_t now(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * INT64_C(1000000000) + time.tv_nsec;
}
static void say(int to, Said round) { write(to, &round, sizeof round); }

/* Part of the function that forks, so that a forked child does the work in the copy that it goes on in. */
#define INLINE static inline __attribute__((always_inline))

INLINE void turn_forever(int to) {
  say(to, 0);
  for (volatile unsigned turns = 0;; turns++) {
  }
}

/* 2^60 calls and no loop. The compiler would make one of it. */
__attribute__((noinline, optnone)) static void call_twice(int depth) {
  if (depth == 0) return;
  call_twice(depth - 1);
  call_twice(depth - 1);
}
static void call_forever(int to) {
  say(to, 0);
  call_twice(60);
}

INLINE void move_forever(int to, int is_copy) {
  const size_t shift = 65536;
  char *memory = malloc(MOVED + shift);
  if (!memory) abort();
  /* The first round also gets the memory from the system. */
  for (int round = 0;; round++) {
    int64_t start = now();
    if (is_copy)
      memmove(memory + shift, memory, MOVED);
    else
      memset(memory, round, MOVED);
    __asm__ volatile("" : : "r"(memory) : "memory");
    if (round == 1) say(to, now() - start);
  }
}

INLINE void work(const char *what, int to) {
  if (strcmp(what, "loop") == 0) turn_forever(to);
  if (strcmp(what, "calls") == 0) call_forever(to);
  move_forever(to, strcmp(what, "copy") == 0);
}
