/* Children of a program whose other threads go on: one computes and never asks the kernel, others take memory. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { FEW = 20, STARTS = 200, SIBLINGS = 3, LARGE = 64 << 10, GROWTHS = 60, SMALL = 4000 };

/* All threads of its parent stood still when the memory was copied, so each turn of the one that computes is whole. */
static int is_still(void *unused) {
  (void)unused;
  unsigned first = first_count, second = second_count;
  rest(1);
#ifdef __linux__
  /* There the threads go on meanwhile. */
  second = first;
#endif
  return first == second && first == first_count ? RIGHT : FAULT;
}
static void *start_children(void *unused) {
  (void)unused;
  int right = 0;
  for (int at = 0; at < FEW; at++) right += is_right(child_of(is_still, NULL)) && goes_on();
  printf("%d of %d children are right, and the thread goes on after each\n", right, FEW);
  return NULL;
}
/* Each wants a copy of the memory while the other may be making one. */
static void both(char **args) {
  (void)args;
  begin_to_compute();
  pthread_t threads[] = {start(start_children, NULL), start(start_children, NULL)};
  for (int at = 0; at < 2; at++) pthread_join(threads[at], NULL);
}
static void computing(char **args) {
  begin_to_compute();
  if (args[0]) pthread_join(start(start_children, NULL), NULL);
  else start_children(NULL);
  /* It ends with the program. */
}

static struct {
  unsigned char *blocks[GROWTHS];
  atomic_int count;
} kept[SIBLINGS];
static atomic_int starts;

static int holds(int number) {
  for (int at = 0, count = kept[number].count; at < count; at++)
    for (int byte = 0; byte < LARGE; byte += 1000)
      if (kept[number].blocks[at][byte] != number + at) return 0;
  return 1;
}
/* Takes and frees small blocks all the time, and keeps one more large one now and then. It goes on until it has all of those. */
static void *allocate(void *argument) {
  int number = (int)(intptr_t)argument, right = 1;
  for (int turn = 1; starts < STARTS || kept[number].count < GROWTHS; turn++) {
    size_t size = 1 + (size_t)(turn * 37 % SMALL);
    unsigned char *small = malloc(size);
    memset(small, turn & 0xff, size);
    int count = kept[number].count;
    if (count < GROWTHS && count * STARTS < starts * GROWTHS) {
      kept[number].blocks[count] = memset(malloc(LARGE), number + count, LARGE);
      kept[number].count = count + 1;
    }
    right &= small[size - 1] == (turn & 0xff);
    free(small);
  }
  return (void *)(intptr_t)(right && holds(number));
}
/* The locks of `malloc` may be taken in the copy, so it only looks. */
static int holds_all(void *unused) {
  (void)unused;
  for (int number = 0; number < SIBLINGS; number++)
    if (!holds(number)) return FAULT;
  return RIGHT;
}
static void allocating(char **args) {
  (void)args;
  pthread_t threads[SIBLINGS];
  for (int at = 0; at < SIBLINGS; at++) threads[at] = start(allocate, (void *)(intptr_t)at);
  int right = 0, right_threads = 0;
  for (; starts < STARTS; starts++) right += is_right(child_of(holds_all, NULL));
  for (int at = 0; at < SIBLINGS; at++) {
    void *result;
    pthread_join(threads[at], &result);
    right_threads += result != NULL;
  }
  printf("%d of %d children are right, and what %d threads have taken\n", right, STARTS, right_threads);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"computing", computing}, {"both", both}, {"allocating", allocating}, {0}}, args);
}
