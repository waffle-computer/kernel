/* Ways to keep a processor busy for good without a call of the system. */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* What a fill or a copy moves at once. A program with threads has less memory. */
#ifndef MOVED
#define MOVED ((size_t)1 << 30)
#endif

/* What the program says once it works, and then for each `SIGUSR1`: how many MiB of a fill or a copy are done. */
typedef int Said;
enum { MIB = 1 << 20, WHOLE = MOVED / MIB };
static void say(int to, Said done) { write(to, &done, sizeof done); }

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

/* The first byte of each MiB in the target says whether the fill or the copy has been there. */
enum { BEFORE = 1, AFTER = 2 };
static struct {
  const volatile char *target;
  volatile int is_on;
  int to;
} move;
#define KEEP_ORDER() __asm__ volatile("" : : : "memory")

/* Between two rounds it says 0, so only a handler that runs in the middle of one says anything between 0 and `WHOLE`. */
static void say_done(int signal) {
  Said done = 0;
  for (size_t at = 0; at < MOVED; at += MIB) done += move.target[at] == AFTER;
  say(move.to, move.is_on ? done : 0);
}

INLINE void move_forever(int to, int is_copy) {
  const size_t shift = 65536;
  char *memory = malloc(MOVED + shift);
  if (!memory) abort();
  char *target = is_copy ? memory + shift : memory;
  move.target = target;
  move.to = to;
  signal(SIGUSR1, say_done);
  for (int round = 0;; round++) {
    for (size_t at = 0; at < MOVED; at += MIB) {
      memory[at] = AFTER;
      target[at] = BEFORE;
    }
    KEEP_ORDER();
    move.is_on = 1;
    KEEP_ORDER();
    if (is_copy)
      memmove(target, memory, MOVED);
    else
      memset(target, AFTER, MOVED);
    KEEP_ORDER();
    move.is_on = 0;
    /* The first round also gets the memory from the system. */
    if (round == 0) say(to, 0);
  }
}

INLINE void work(const char *what, int to) {
  if (strcmp(what, "loop") == 0) turn_forever(to);
  if (strcmp(what, "calls") == 0) call_forever(to);
  move_forever(to, strcmp(what, "copy") == 0);
}
