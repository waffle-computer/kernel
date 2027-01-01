/*
 * A program asks for a child when its stack is nearly full. It gets one or its stack ends it, and nothing in between. How deep
 * it can go differs from run to run.
 */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { TRIES = 40, STEP = 1000 };
static int line[2];
static volatile int sink, wanted, limit;

static int speaks(void *unused) {
  (void)unused;
  tell(line[1], 'c');
  return RIGHT;
}
__attribute__((noinline)) static void ask_for_a_child(void) { _exit(is_right(child_of(speaks, NULL)) ? RIGHT : FAULT); }
__attribute__((noinline)) static void say_how_deep(void) { tell(line[1], 'd'); }
/* Keeps nothing in memory, and neither do its frames, so that in WebAssembly the engine's own stack ends first. */
__attribute__((noinline)) static int descend(int depth) {
  if (limit < 0) return 0;
  if (depth == wanted) ask_for_a_child();
  if (wanted == 0 && depth % STEP == 0) say_how_deep();
  int below = descend(depth + 1);
  sink += below;
  return below ^ depth;
}
static int descends(void *depth) {
  no_core();
  close(line[0]);
  wanted = *(int *)depth;
  return descend(1);
}
/* How it ends, and what is said until all are gone. */
static int spoken(int depth, const char **end) {
  int count = 0;
  two_ends(line);
  pid_t child = child_of(descends, &depth);
  close(line[1]);
  while (hear(line[0]) != 0) count++;
  close(line[0]);
  *end = end_of(child);
  return count;
}

int main(void) {
  begin();
  const char *end;
  int deepest = spoken(0, &end) * STEP, worked = 0, wrong = 0;
  printf("without a child it %s\n", end);
  /* From nine tenths of that to a bit more. */
  for (int at = 0; at < TRIES; at++) {
    int depth = deepest / 100 * 90 + deepest / 100 * 12 / TRIES * at;
    int spoke = spoken(depth, &end);
    int is_cut = strcmp(end, "ended by 11") == 0, works = strcmp(end, "exited with 3") == 0 && spoke == 1;
    if (!is_cut && !works) printf("at %d of %d it %s, and %d spoke\n", depth, deepest, end, spoke);
    worked += works;
    wrong += !is_cut && !works;
  }
  printf("some get a child: %d, all others are ended by their stack: %d\n", worked > 0, wrong == 0);
  spoken(1, &end);
  printf("and then one %s\n", end);
  return 0;
}
