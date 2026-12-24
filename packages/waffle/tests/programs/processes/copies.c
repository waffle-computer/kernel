/* A forked process begins with exactly the memory of its parent, and then each has its own. */
#include "common.h"
#include <signal.h>

enum { WORDS = 1 << 16, CHANGES = 3000, MORE = 1 << 20 };
#define FOUR(x) x, x, x, x
#define MANY(x) FOUR(FOUR(FOUR(FOUR(x))))
static unsigned given[WORDS] = {MANY(0x5a5a5a5a), [9000] = MANY(77), [40000] = MANY(0xffffffff)};
static unsigned zeros[WORDS];
static unsigned state;

/* Runs before `main`, so what it writes isn't in the file of the program. */
__attribute__((constructor)) static void prepare(void) {
  for (int at = 0; at < 100; at++) given[20000 + at] = 0x1234u + (unsigned)at;
}
static unsigned next(void) { return state = state * 1103515245u + 12345u, state >> 8; }
static unsigned sum(unsigned hash, const unsigned *words, size_t count) {
  for (size_t at = 0; at < count; at++) hash = (hash ^ words[at]) * 16777619u;
  return hash;
}
static void change(unsigned *words) {
  for (int at = 0; at < CHANGES; at++) words[next() % WORDS] = next() % 3 ? next() : 0;
}
static unsigned all_of(const unsigned *heap, size_t size) { return sum(sum(sum(1, given, WORDS), zeros, WORDS), heap, size); }

int main(void) {
  begin();
  int wrong = 0, mixed = 0;
  for (unsigned seed = 1; seed <= 8; seed++) {
    state = seed;
    size_t size = MORE / sizeof(unsigned) * seed;
    unsigned *heap = malloc(size * sizeof *heap);
    memset(heap, seed % 2 ? 0 : 255, size * sizeof *heap);
    change(given);
    change(zeros);
    /* What was given with the program is 0 now, and must not come back in the child. */
    memset(given + 40000, 0, sizeof(unsigned) * 128);
    for (size_t at = 0; at < size; at += 4099) heap[at] = next();
    unsigned before = all_of(heap, size);
    int line[2];
    two_ends(line);
    pid_t child = checked(fork());
    if (child == 0) {
      unsigned seen = all_of(heap, size);
      change(given);
      change(heap);
      pid_t below = checked(fork());
      if (below == 0) _exit(seen != before);
      _exit(strcmp(end_of(below), "exited with 0") != 0 || write(line[1], &seen, sizeof seen) != sizeof seen);
    }
    unsigned seen = 0;
    close(line[1]);
    if (read(line[0], &seen, sizeof seen) != sizeof seen) wrong++;
    close(line[0]);
    wrong += seen != before || strcmp(end_of(child), "exited with 0") != 0;
    mixed += all_of(heap, size) != before;
    free(heap);
  }
  printf("children that began with other memory: %d, parents that changed: %d\n", wrong, mixed);
  return 0;
}
